package main

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"cloud.google.com/go/longrunning/autogen/longrunningpb"
	repb "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"google.golang.org/genproto/googleapis/rpc/errdetails"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/durationpb"
)

// opStream is a server stream that records the operations sent to it.
type opStream struct {
	grpc.ServerStream
	ctx  context.Context
	mu   sync.Mutex
	sent []*longrunningpb.Operation
}

func (o *opStream) Context() context.Context { return o.ctx }

func (o *opStream) Send(op *longrunningpb.Operation) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.sent = append(o.sent, op)
	return nil
}

func (o *opStream) first() *longrunningpb.Operation {
	o.mu.Lock()
	defer o.mu.Unlock()
	if len(o.sent) == 0 {
		return nil
	}
	return o.sent[0]
}

func (o *opStream) last(t *testing.T) *repb.ExecuteResponse {
	t.Helper()
	o.mu.Lock()
	defer o.mu.Unlock()
	op := o.sent[len(o.sent)-1]
	if !op.Done {
		t.Fatalf("last operation %s is not done", op.Name)
	}
	response := &repb.ExecuteResponse{}
	if err := op.GetResponse().UnmarshalTo(response); err != nil {
		t.Fatal(err)
	}
	return response
}

func (o *opStream) stages(t *testing.T) []repb.ExecutionStage_Value {
	t.Helper()
	o.mu.Lock()
	defer o.mu.Unlock()
	var out []repb.ExecutionStage_Value
	for _, op := range o.sent {
		metadata := &repb.ExecuteOperationMetadata{}
		if err := op.Metadata.UnmarshalTo(metadata); err != nil {
			t.Fatal(err)
		}
		out = append(out, metadata.Stage)
	}
	return out
}

func storeAction(t *testing.T, s *server, action *repb.Action, command *repb.Command) *repb.Digest {
	t.Helper()
	data, err := proto.Marshal(command)
	if err != nil {
		t.Fatal(err)
	}
	if action.CommandDigest, err = s.put(data); err != nil {
		t.Fatal(err)
	}
	if data, err = proto.Marshal(action); err != nil {
		t.Fatal(err)
	}
	d, err := s.put(data)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func echoAction(t *testing.T, s *server) *repb.Digest {
	return storeAction(t, s, &repb.Action{}, &repb.Command{Arguments: []string{"echo", "hi"}})
}

// counted returns a runner that counts its calls and answers with fn.
func counted(calls *atomic.Int32, fn runner) runner {
	return func(ctx context.Context, a *repb.Action, c *repb.Command) (*repb.ActionResult, error) {
		calls.Add(1)
		return fn(ctx, a, c)
	}
}

func exitWith(code int32) runner {
	return func(context.Context, *repb.Action, *repb.Command) (*repb.ActionResult, error) {
		return &repb.ActionResult{ExitCode: code}, nil
	}
}

// blockUntilDone runs until its context ends and reports the end on ended.
func blockUntilDone(started chan<- struct{}, ended chan<- error) runner {
	return func(ctx context.Context, a *repb.Action, c *repb.Command) (*repb.ActionResult, error) {
		close(started)
		<-ctx.Done()
		ended <- ctx.Err()
		return nil, ctx.Err()
	}
}

func execute(t *testing.T, s *server, ctx context.Context, req *repb.ExecuteRequest, run runner) (*opStream, error) {
	t.Helper()
	stream := &opStream{ctx: ctx}
	return stream, s.execute(ctx, req, stream.Send, run)
}

func TestExecuteRunsOnceAndServesRepeatsFromCache(t *testing.T) {
	s := &server{root: t.TempDir(), slots: make(chan struct{}, 1)}
	digest := echoAction(t, s)
	var calls atomic.Int32
	run := counted(&calls, exitWith(0))

	stream, err := execute(t, s, t.Context(), &repb.ExecuteRequest{ActionDigest: digest}, run)
	if err != nil {
		t.Fatal(err)
	}
	if response := stream.last(t); response.CachedResult || response.Status.GetCode() != 0 {
		t.Fatalf("first run: %v", response)
	}
	stages := stream.stages(t)
	if stages[len(stages)-1] != repb.ExecutionStage_COMPLETED {
		t.Fatalf("stages %v", stages)
	}

	again, err := execute(t, s, t.Context(), &repb.ExecuteRequest{ActionDigest: digest}, run)
	if err != nil {
		t.Fatal(err)
	}
	if !again.last(t).CachedResult {
		t.Fatal("repeat was not served from the action cache")
	}

	if _, err := execute(t, s, t.Context(), &repb.ExecuteRequest{ActionDigest: digest, SkipCacheLookup: true}, run); err != nil {
		t.Fatal(err)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("runner called %d times, want 2", got)
	}
}

func TestExecuteDoesNotCacheFailuresOrDoNotCache(t *testing.T) {
	s := &server{root: t.TempDir(), slots: make(chan struct{}, 1)}
	var calls atomic.Int32
	failing := echoAction(t, s)
	for range 2 {
		stream, err := execute(t, s, t.Context(), &repb.ExecuteRequest{ActionDigest: failing}, counted(&calls, exitWith(1)))
		if err != nil {
			t.Fatal(err)
		}
		if response := stream.last(t); response.CachedResult || response.Result.ExitCode != 1 {
			t.Fatalf("failing action: %v", response)
		}
	}
	uncached := storeAction(t, s, &repb.Action{DoNotCache: true}, &repb.Command{Arguments: []string{"date"}})
	for range 2 {
		if _, err := execute(t, s, t.Context(), &repb.ExecuteRequest{ActionDigest: uncached}, counted(&calls, exitWith(0))); err != nil {
			t.Fatal(err)
		}
	}
	if got := calls.Load(); got != 4 {
		t.Fatalf("runner called %d times, want 4", got)
	}
}

func TestExecuteRefusesBeforeRunning(t *testing.T) {
	s := &server{root: t.TempDir(), slots: make(chan struct{}, 1)}
	var calls atomic.Int32
	run := counted(&calls, exitWith(0))
	missing := digestOf([]byte("never stored"))
	cases := []struct {
		name string
		req  *repb.ExecuteRequest
		code codes.Code
	}{
		{name: "instance", req: &repb.ExecuteRequest{InstanceName: "other", ActionDigest: echoAction(t, s)}, code: codes.InvalidArgument},
		{name: "digest function", req: &repb.ExecuteRequest{DigestFunction: repb.DigestFunction_BLAKE3, ActionDigest: echoAction(t, s)}, code: codes.InvalidArgument},
		{name: "unknown property", req: &repb.ExecuteRequest{ActionDigest: storeAction(t, s,
			&repb.Action{Platform: &repb.Platform{Properties: []*repb.Platform_Property{{Name: "container-image", Value: "docker://x"}}}},
			&repb.Command{Arguments: []string{"true"}})}, code: codes.InvalidArgument},
		{name: "other OS", req: &repb.ExecuteRequest{ActionDigest: storeAction(t, s, &repb.Action{},
			&repb.Command{Arguments: []string{"true"}, Platform: &repb.Platform{Properties: []*repb.Platform_Property{{Name: "OSFamily", Value: "Windows"}}}})}, code: codes.InvalidArgument},
		{name: "timeout too long", req: &repb.ExecuteRequest{ActionDigest: storeAction(t, s,
			&repb.Action{Timeout: durationpb.New(maxActionTimeout + time.Second)}, &repb.Command{Arguments: []string{"true"}})}, code: codes.InvalidArgument},
		{name: "missing action", req: &repb.ExecuteRequest{ActionDigest: missing}, code: codes.FailedPrecondition},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, err := execute(t, s, t.Context(), c.req, run)
			if status.Code(err) != c.code {
				t.Fatalf("got %v, want %s", err, c.code)
			}
		})
	}
	if got := calls.Load(); got != 0 {
		t.Fatalf("runner called %d times", got)
	}

	_, err := execute(t, s, t.Context(), &repb.ExecuteRequest{ActionDigest: missing}, run)
	var failure *errdetails.PreconditionFailure
	for _, d := range status.Convert(err).Details() {
		if f, ok := d.(*errdetails.PreconditionFailure); ok {
			failure = f
		}
	}
	want := "blobs/" + missing.Hash + "/12"
	if failure == nil || failure.Violations[0].Type != "MISSING" || failure.Violations[0].Subject != want {
		t.Fatalf("precondition failure %v, want MISSING %s", failure, want)
	}

	linux := storeAction(t, s,
		&repb.Action{Platform: &repb.Platform{Properties: []*repb.Platform_Property{{Name: "OSFamily", Value: "Linux"}}}},
		&repb.Command{Arguments: []string{"true"}})
	if _, err := execute(t, s, t.Context(), &repb.ExecuteRequest{ActionDigest: linux}, run); err != nil {
		t.Fatalf("OSFamily=Linux: %v", err)
	}
}

func TestExecuteReportsTimeoutAndLossWithoutReplay(t *testing.T) {
	s := &server{root: t.TempDir(), slots: make(chan struct{}, 1)}
	var calls atomic.Int32
	slow := storeAction(t, s, &repb.Action{Timeout: durationpb.New(10 * time.Millisecond)}, &repb.Command{Arguments: []string{"sleep", "9"}})
	waitForDeadline := func(ctx context.Context, a *repb.Action, c *repb.Command) (*repb.ActionResult, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	stream, err := execute(t, s, t.Context(), &repb.ExecuteRequest{ActionDigest: slow}, counted(&calls, waitForDeadline))
	if err != nil {
		t.Fatal(err)
	}
	if code := codes.Code(stream.last(t).Status.GetCode()); code != codes.DeadlineExceeded {
		t.Fatalf("timeout status %s", code)
	}

	lost := echoAction(t, s)
	loseGuest := func(context.Context, *repb.Action, *repb.Command) (*repb.ActionResult, error) {
		return nil, errors.New("provider session closed")
	}
	stream, err = execute(t, s, t.Context(), &repb.ExecuteRequest{ActionDigest: lost}, counted(&calls, loseGuest))
	if err != nil {
		t.Fatal(err)
	}
	if response := stream.last(t); response.Status.GetCode() == 0 || response.Result != nil {
		t.Fatalf("lost run: %v", response)
	}
	if _, err := s.GetActionResult(t.Context(), &repb.GetActionResultRequest{ActionDigest: lost}); status.Code(err) != codes.NotFound {
		t.Fatalf("lost run was cached: %v", err)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("runner called %d times, want 2", got)
	}
}

func TestWaitExecutionReattachesWithinGrace(t *testing.T) {
	s := &server{root: t.TempDir(), slots: make(chan struct{}, 1), ops: operations{grace: time.Hour}}
	release := make(chan struct{})
	var calls atomic.Int32
	run := counted(&calls, func(ctx context.Context, a *repb.Action, c *repb.Command) (*repb.ActionResult, error) {
		<-release
		return &repb.ActionResult{ExitCode: 0}, nil
	})
	ctx, leave := context.WithCancel(t.Context())
	stream := &opStream{ctx: ctx}
	done := make(chan error)
	req := &repb.ExecuteRequest{ActionDigest: echoAction(t, s)}
	go func() { done <- s.execute(ctx, req, stream.Send, run) }()
	for stream.first() == nil {
		time.Sleep(time.Millisecond)
	}
	leave()
	if err := <-done; status.Code(err) != codes.Canceled {
		t.Fatalf("detached Execute returned %v", err)
	}

	waiter := &opStream{ctx: t.Context()}
	waited := make(chan error)
	go func() { waited <- s.WaitExecution(&repb.WaitExecutionRequest{Name: stream.first().Name}, waiter) }()
	close(release)
	if err := <-waited; err != nil {
		t.Fatal(err)
	}
	if response := waiter.last(t); response.Status.GetCode() != 0 || response.Result == nil {
		t.Fatalf("reattached result %v", response)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("runner called %d times, want 1", got)
	}
}

func TestExecuteCancelsAfterEveryClientLeaves(t *testing.T) {
	s := &server{root: t.TempDir(), slots: make(chan struct{}, 1), ops: operations{grace: time.Millisecond}}
	started, ended := make(chan struct{}), make(chan error, 1)
	var calls atomic.Int32
	ctx, leave := context.WithCancel(t.Context())
	stream := &opStream{ctx: ctx}
	done := make(chan error)
	req := &repb.ExecuteRequest{ActionDigest: echoAction(t, s)}
	go func() { done <- s.execute(ctx, req, stream.Send, counted(&calls, blockUntilDone(started, ended))) }()
	<-started
	leave()
	<-done
	if err := <-ended; !errors.Is(err, context.Canceled) {
		t.Fatalf("runner ended with %v", err)
	}

	waiter := &opStream{ctx: t.Context()}
	if err := s.WaitExecution(&repb.WaitExecutionRequest{Name: stream.first().Name}, waiter); err != nil {
		t.Fatal(err)
	}
	if code := codes.Code(waiter.last(t).Status.GetCode()); code != codes.Canceled {
		t.Fatalf("abandoned operation status %s", code)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("runner called %d times, want 1", got)
	}
}

func TestOperationsAreBounded(t *testing.T) {
	s := &server{root: t.TempDir(), slots: make(chan struct{}, 1), ops: operations{limit: 1, grace: time.Hour}}
	started, release := make(chan struct{}), make(chan struct{})
	hold := func(context.Context, *repb.Action, *repb.Command) (*repb.ActionResult, error) {
		close(started)
		<-release
		return &repb.ActionResult{}, nil
	}
	ctx, leave := context.WithCancel(t.Context())
	stream := &opStream{ctx: ctx}
	done := make(chan error)
	req := &repb.ExecuteRequest{ActionDigest: echoAction(t, s)}
	go func() { done <- s.execute(ctx, req, stream.Send, hold) }()
	<-started
	other := storeAction(t, s, &repb.Action{}, &repb.Command{Arguments: []string{"true"}})
	if _, err := execute(t, s, t.Context(), &repb.ExecuteRequest{ActionDigest: other}, exitWith(0)); status.Code(err) != codes.ResourceExhausted {
		t.Fatalf("second action while full: %v", err)
	}

	leave()
	<-done
	close(release)
	first := stream.first().Name
	if err := s.WaitExecution(&repb.WaitExecutionRequest{Name: first}, &opStream{ctx: t.Context()}); err != nil {
		t.Fatal(err)
	}

	if _, err := execute(t, s, t.Context(), &repb.ExecuteRequest{ActionDigest: other}, exitWith(0)); err != nil {
		t.Fatalf("action after the first finished: %v", err)
	}
	if err := s.WaitExecution(&repb.WaitExecutionRequest{Name: first}, &opStream{ctx: t.Context()}); status.Code(err) != codes.NotFound {
		t.Fatalf("evicted operation: %v", err)
	}
}
