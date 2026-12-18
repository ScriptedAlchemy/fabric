package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"strings"
	"sync"
	"time"

	"cloud.google.com/go/longrunning/autogen/longrunningpb"
	repb "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"google.golang.org/genproto/googleapis/rpc/errdetails"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"
)

const (
	// defaultActionTimeout applies when an Action sets no timeout.
	defaultActionTimeout = time.Hour
	// maxActionTimeout is the longest timeout an Action may request.
	maxActionTimeout = 24 * time.Hour
	// defaultOperationLimit bounds the operations the server remembers,
	// running and finished together.
	defaultOperationLimit = 4096
	// defaultDetachGrace is how long a running operation waits for a client
	// to reattach through WaitExecution after its last watcher leaves. When
	// it passes, the action is cancelled.
	defaultDetachGrace = 30 * time.Second
)

// platformProperties lists the platform properties an action may name, with
// the values each accepts. Every guest is Linux.
var platformProperties = map[string]func(string) bool{
	"OSFamily": func(v string) bool { return strings.EqualFold(v, "linux") },
}

// operations remembers executions so WaitExecution can reattach to them. Its
// zero value is ready to use. It holds at most limit operations. A new one
// evicts the oldest finished operation, and is refused when every remembered
// operation is still running.
type operations struct {
	active   sync.WaitGroup
	mu       sync.Mutex
	byName   map[string]*operation
	finished []*operation  // completion order, oldest first
	limit    int           // zero means defaultOperationLimit
	grace    time.Duration // zero means defaultDetachGrace
}

// operation is one execution. Its fields after name, digest and cancel are
// guarded by operations.mu.
type operation struct {
	name     string
	digest   *repb.Digest
	cancel   context.CancelFunc
	stage    repb.ExecutionStage_Value
	response *repb.ExecuteResponse // set once, when the operation is done
	changed  chan struct{}         // closed and replaced on every change
	watchers int
	idle     *time.Timer // cancels the action if nobody reattaches
}

func (o *operations) add(digest *repb.Digest, cancel context.CancelFunc) (*operation, error) {
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return nil, status.Errorf(codes.Internal, "operation name: %v", err)
	}
	op := &operation{
		name:    "operations/" + hex.EncodeToString(id[:]),
		digest:  digest,
		cancel:  cancel,
		stage:   repb.ExecutionStage_QUEUED,
		changed: make(chan struct{}),
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.byName == nil {
		o.byName = map[string]*operation{}
	}
	limit := o.limit
	if limit == 0 {
		limit = defaultOperationLimit
	}
	if len(o.byName) >= limit {
		if len(o.finished) == 0 {
			return nil, status.Errorf(codes.ResourceExhausted, "%d actions are already running", len(o.byName))
		}
		delete(o.byName, o.finished[0].name)
		o.finished[0] = nil
		o.finished = o.finished[1:]
	}
	o.byName[op.name] = op
	return op, nil
}

func (o *operations) lookup(name string) *operation {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.byName[name]
}

func (o *operations) setStage(op *operation, stage repb.ExecutionStage_Value) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if op.response != nil {
		return
	}
	op.stage = stage
	close(op.changed)
	op.changed = make(chan struct{})
}

func (o *operations) finish(op *operation, response *repb.ExecuteResponse) {
	o.mu.Lock()
	defer o.mu.Unlock()
	op.stage = repb.ExecutionStage_COMPLETED
	op.response = response
	close(op.changed)
	if op.idle != nil {
		op.idle.Stop()
		op.idle = nil
	}
	o.finished = append(o.finished, op)
}

func (o *operations) attach(op *operation) {
	o.mu.Lock()
	defer o.mu.Unlock()
	op.watchers++
	if op.idle != nil {
		op.idle.Stop()
		op.idle = nil
	}
}

// detach drops a watcher. When the last one leaves a running operation, the
// action is cancelled unless a watcher attaches within the grace period.
func (o *operations) detach(op *operation) {
	o.mu.Lock()
	defer o.mu.Unlock()
	op.watchers--
	if op.watchers > 0 || op.response != nil {
		return
	}
	grace := o.grace
	if grace == 0 {
		grace = defaultDetachGrace
	}
	op.idle = time.AfterFunc(grace, func() {
		o.mu.Lock()
		defer o.mu.Unlock()
		if op.watchers == 0 {
			op.cancel()
		}
	})
}

// snapshot returns the operation's current state, the channel closed on its
// next change, and whether it is done.
func (o *operations) snapshot(op *operation) (*longrunningpb.Operation, <-chan struct{}, bool, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	metadata, err := anypb.New(&repb.ExecuteOperationMetadata{Stage: op.stage, ActionDigest: op.digest})
	if err != nil {
		return nil, nil, false, status.Errorf(codes.Internal, "operation metadata: %v", err)
	}
	out := &longrunningpb.Operation{Name: op.name, Metadata: metadata}
	if op.response == nil {
		return out, op.changed, false, nil
	}
	response, err := anypb.New(op.response)
	if err != nil {
		return nil, nil, false, status.Errorf(codes.Internal, "operation response: %v", err)
	}
	out.Done = true
	out.Result = &longrunningpb.Operation_Response{Response: response}
	return out, op.changed, true, nil
}

// watch streams an operation's state until it is done or the caller leaves.
func (s *server) watch(ctx context.Context, op *operation, send func(*longrunningpb.Operation) error) error {
	s.ops.attach(op)
	defer s.ops.detach(op)
	for {
		current, changed, done, err := s.ops.snapshot(op)
		if err != nil {
			return err
		}
		if err := send(current); err != nil {
			return err
		}
		if done {
			return nil
		}
		select {
		case <-changed:
		case <-ctx.Done():
			return status.FromContextError(ctx.Err()).Err()
		}
	}
}

func (s *server) Execute(req *repb.ExecuteRequest, stream repb.Execution_ExecuteServer) error {
	return s.execute(stream.Context(), req, stream.Send, s.run)
}

func (s *server) WaitExecution(req *repb.WaitExecutionRequest, stream repb.Execution_WaitExecutionServer) error {
	op := s.ops.lookup(req.Name)
	if op == nil {
		return status.Errorf(codes.NotFound, "operation %q is not known", req.Name)
	}
	return s.watch(stream.Context(), op, stream.Send)
}

type runner func(context.Context, *repb.Action, *repb.Command) (*repb.ActionResult, error)

// execute checks the request, answers from the action cache when it may, and
// otherwise runs the action once. Errors found before the operation exists
// are gRPC errors. Errors from running it are the response's status. A lost
// or failed run is reported, never run again.
func (s *server) execute(ctx context.Context, req *repb.ExecuteRequest, send func(*longrunningpb.Operation) error, run runner) error {
	if err := checkRequest(req.InstanceName, req.DigestFunction); err != nil {
		return err
	}
	action := &repb.Action{}
	if err := s.load(req.ActionDigest, action); err != nil {
		return err
	}
	command := &repb.Command{}
	if err := s.load(action.CommandDigest, command); err != nil {
		return err
	}
	if err := checkPlatform(action.Platform); err != nil {
		return err
	}
	if err := checkPlatform(command.Platform); err != nil {
		return err
	}
	timeout, err := actionTimeout(action)
	if err != nil {
		return err
	}

	cache := !action.DoNotCache
	if cache && !req.SkipCacheLookup {
		result, err := s.GetActionResult(ctx, &repb.GetActionResultRequest{ActionDigest: req.ActionDigest})
		switch status.Code(err) {
		case codes.OK:
			op, err := s.ops.add(req.ActionDigest, func() {})
			if err != nil {
				return err
			}
			s.ops.finish(op, &repb.ExecuteResponse{Result: result, CachedResult: true})
			return s.watch(ctx, op, send)
		case codes.NotFound:
		default:
			return err
		}
	}

	runCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	op, err := s.ops.add(req.ActionDigest, cancel)
	if err != nil {
		cancel()
		return err
	}
	s.ops.active.Add(1)
	go func() {
		defer s.ops.active.Done()
		defer cancel()
		s.ops.finish(op, s.perform(runCtx, op, action, command, timeout, cache, run))
	}()
	return s.watch(ctx, op, send)
}

// perform waits for a slot, runs the action under its timeout and records a
// successful result in the action cache.
func (s *server) perform(ctx context.Context, op *operation, action *repb.Action, command *repb.Command, timeout time.Duration, cache bool, run runner) *repb.ExecuteResponse {
	if s.slots != nil {
		select {
		case s.slots <- struct{}{}:
			defer func() { <-s.slots }()
		case <-ctx.Done():
			return &repb.ExecuteResponse{Status: status.New(codes.Canceled, "cancelled while queued").Proto()}
		}
	}
	s.ops.setStage(op, repb.ExecutionStage_EXECUTING)
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	result, err := run(runCtx, action, command)
	switch {
	case ctx.Err() != nil:
		return &repb.ExecuteResponse{Result: result, Status: status.New(codes.Canceled, "cancelled after every client left").Proto()}
	case runCtx.Err() != nil:
		return &repb.ExecuteResponse{Result: result, Status: status.Newf(codes.DeadlineExceeded, "action exceeded its %s timeout", timeout).Proto()}
	case err != nil:
		return &repb.ExecuteResponse{Result: result, Status: status.Convert(err).Proto()}
	}
	response := &repb.ExecuteResponse{Result: result}
	if cache && result.ExitCode == 0 {
		_, err := s.UpdateActionResult(ctx, &repb.UpdateActionResultRequest{ActionDigest: op.digest, ActionResult: result})
		if err != nil {
			response.Message = fmt.Sprintf("result not cached: %v", err)
		}
	}
	return response
}

// load reads a stored message. A missing blob is FAILED_PRECONDITION with a
// MISSING violation, so the client uploads it and retries.
func (s *server) load(d *repb.Digest, m proto.Message) error {
	data, err := s.get(d)
	if status.Code(err) == codes.NotFound {
		st := status.Newf(codes.FailedPrecondition, "blob %s/%d is missing", d.Hash, d.SizeBytes)
		detailed, derr := st.WithDetails(&errdetails.PreconditionFailure{Violations: []*errdetails.PreconditionFailure_Violation{{
			Type:    "MISSING",
			Subject: fmt.Sprintf("blobs/%s/%d", d.Hash, d.SizeBytes),
		}}})
		if derr != nil {
			return st.Err()
		}
		return detailed.Err()
	}
	if err != nil {
		return err
	}
	if err := proto.Unmarshal(data, m); err != nil {
		return status.Errorf(codes.InvalidArgument, "blob %s/%d is not a %s: %v", d.Hash, d.SizeBytes, m.ProtoReflect().Descriptor().Name(), err)
	}
	return nil
}

func checkPlatform(p *repb.Platform) error {
	seen := map[string]bool{}
	for _, prop := range p.GetProperties() {
		accept, ok := platformProperties[prop.Name]
		if !ok {
			return status.Errorf(codes.InvalidArgument, "platform property %q is not supported", prop.Name)
		}
		if seen[prop.Name] {
			return status.Errorf(codes.InvalidArgument, "platform property %q is repeated", prop.Name)
		}
		seen[prop.Name] = true
		if !accept(prop.Value) {
			return status.Errorf(codes.InvalidArgument, "platform property %s=%q is not supported", prop.Name, prop.Value)
		}
	}
	return nil
}

func actionTimeout(a *repb.Action) (time.Duration, error) {
	if a.Timeout == nil {
		return defaultActionTimeout, nil
	}
	if err := a.Timeout.CheckValid(); err != nil {
		return 0, status.Errorf(codes.InvalidArgument, "action timeout: %v", err)
	}
	timeout := a.Timeout.AsDuration()
	if timeout <= 0 || timeout > maxActionTimeout {
		return 0, status.Errorf(codes.InvalidArgument, "action timeout %s is outside (0, %s]", timeout, maxActionTimeout)
	}
	return timeout, nil
}
