package main

import (
	"bytes"
	"context"
	"net"
	"os"
	"path/filepath"
	"sync"
	"testing"

	repb "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/status"
	"google.golang.org/grpc/test/bufconn"
	"google.golang.org/protobuf/proto"
)

func newActionCacheClient(t *testing.T) (*server, repb.ActionCacheClient) {
	t.Helper()
	s := &server{root: t.TempDir()}
	l := bufconn.Listen(1 << 20)
	g := grpc.NewServer()
	repb.RegisterActionCacheServer(g, s)
	go g.Serve(l)
	t.Cleanup(g.Stop)
	c, err := grpc.NewClient("passthrough:///action-cache", grpc.WithTransportCredentials(insecure.NewCredentials()), grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) {
		return l.DialContext(ctx)
	}))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return s, repb.NewActionCacheClient(c)
}

func storeActionCacheFixture(t *testing.T, s *server, msg proto.Message) *repb.Digest {
	t.Helper()
	data, err := (proto.MarshalOptions{Deterministic: true}).Marshal(msg)
	if err != nil {
		t.Fatal(err)
	}
	d, err := s.put(data)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func cacheableActionFixture(t *testing.T, s *server) *repb.Action {
	t.Helper()
	return &repb.Action{
		CommandDigest:   storeActionCacheFixture(t, s, &repb.Command{Arguments: []string{"test"}, OutputPaths: []string{"out", "other", "dir"}}),
		InputRootDigest: digestOf(nil),
	}
}

func requireActionCacheCode(t *testing.T, err error, code codes.Code) {
	t.Helper()
	if status.Code(err) != code {
		t.Fatalf("got %v, want status %v", err, code)
	}
}

func TestActionCacheRoundTripAndInlining(t *testing.T) {
	s, c := newActionCacheClient(t)
	ctx := t.Context()
	d := storeActionCacheFixture(t, s, cacheableActionFixture(t, s))
	get := &repb.GetActionResultRequest{ActionDigest: d}
	_, err := c.GetActionResult(ctx, get)
	requireActionCacheCode(t, err, codes.NotFound)

	result := &repb.ActionResult{
		StdoutRaw: []byte("stdout"), StderrRaw: []byte("stderr"),
		OutputFiles: []*repb.OutputFile{
			{Path: "out", Contents: []byte("file"), Digest: digestOf([]byte("file")), IsExecutable: true},
			{Path: "other", Digest: digestOf(nil)},
		},
	}
	updated, err := c.UpdateActionResult(ctx, &repb.UpdateActionResultRequest{ActionDigest: d, ActionResult: result, DigestFunction: repb.DigestFunction_SHA256})
	requireActionCacheCode(t, err, codes.OK)
	for _, item := range []struct {
		blob *repb.Digest
		want []byte
	}{
		{blob: updated.StdoutDigest, want: result.StdoutRaw},
		{blob: updated.StderrDigest, want: result.StderrRaw},
		{blob: updated.OutputFiles[0].Digest, want: result.OutputFiles[0].Contents},
	} {
		data, err := s.get(item.blob)
		if err != nil || !bytes.Equal(data, item.want) {
			t.Fatalf("CAS output = %q, %v, want %q", data, err, item.want)
		}
	}

	// A fresh server over the same state sees the published entry.
	reopened := &server{root: s.root}
	plain, err := reopened.GetActionResult(ctx, get)
	requireActionCacheCode(t, err, codes.OK)
	if !proto.Equal(plain, updated) || len(plain.StdoutRaw) != 0 || len(plain.StderrRaw) != 0 || len(plain.OutputFiles[0].Contents) != 0 {
		t.Fatalf("plain result = %v, update reply = %v", plain, updated)
	}
	get.InlineStdout, get.InlineStderr, get.InlineOutputFiles = true, true, []string{"out"}
	inlined, err := c.GetActionResult(ctx, get)
	requireActionCacheCode(t, err, codes.OK)
	want := proto.CloneOf(plain)
	want.StdoutRaw, want.StderrRaw, want.OutputFiles[0].Contents = result.StdoutRaw, result.StderrRaw, result.OutputFiles[0].Contents
	if !proto.Equal(inlined, want) {
		t.Fatalf("inlined result = %v, want %v", inlined, want)
	}
	get.ActionDigest = &repb.Digest{Hash: d.Hash, SizeBytes: d.SizeBytes + 1}
	_, err = c.GetActionResult(ctx, get)
	requireActionCacheCode(t, err, codes.NotFound)
}

func TestActionCacheRefusesInvalidRequestsAndUncacheableResults(t *testing.T) {
	s, c := newActionCacheClient(t)
	ctx := t.Context()
	action := cacheableActionFixture(t, s)
	d := storeActionCacheFixture(t, s, action)
	action.DoNotCache = true
	uncacheable := storeActionCacheFixture(t, s, action)
	action.DoNotCache, action.CommandDigest = false, digestOf([]byte("missing command"))
	missingCommand := storeActionCacheFixture(t, s, action)
	for _, tc := range []struct {
		name string
		req  *repb.UpdateActionResultRequest
		code codes.Code
	}{
		{"instance", &repb.UpdateActionResultRequest{InstanceName: "other", ActionDigest: d, ActionResult: &repb.ActionResult{}}, codes.InvalidArgument},
		{"algorithm", &repb.UpdateActionResultRequest{DigestFunction: repb.DigestFunction_SHA1, ActionDigest: d, ActionResult: &repb.ActionResult{}}, codes.InvalidArgument},
		{"digest", &repb.UpdateActionResultRequest{ActionDigest: &repb.Digest{Hash: "../action"}, ActionResult: &repb.ActionResult{}}, codes.InvalidArgument},
		{"wrong size", &repb.UpdateActionResultRequest{ActionDigest: &repb.Digest{Hash: d.Hash, SizeBytes: d.SizeBytes + 1}, ActionResult: &repb.ActionResult{}}, codes.FailedPrecondition},
		{"error exit", &repb.UpdateActionResultRequest{ActionDigest: d, ActionResult: &repb.ActionResult{ExitCode: 1}}, codes.InvalidArgument},
		{"missing result", &repb.UpdateActionResultRequest{ActionDigest: d}, codes.InvalidArgument},
		{"do not cache", &repb.UpdateActionResultRequest{ActionDigest: uncacheable, ActionResult: &repb.ActionResult{}}, codes.FailedPrecondition},
		{"missing action", &repb.UpdateActionResultRequest{ActionDigest: digestOf([]byte("missing action")), ActionResult: &repb.ActionResult{}}, codes.FailedPrecondition},
		{"missing command", &repb.UpdateActionResultRequest{ActionDigest: missingCommand, ActionResult: &repb.ActionResult{}}, codes.FailedPrecondition},
		{"missing log", &repb.UpdateActionResultRequest{ActionDigest: d, ActionResult: &repb.ActionResult{StdoutDigest: digestOf([]byte("missing log"))}}, codes.FailedPrecondition},
		{"mismatched inline bytes", &repb.UpdateActionResultRequest{ActionDigest: d, ActionResult: &repb.ActionResult{StdoutDigest: digestOf([]byte("wrong")), StdoutRaw: []byte("right")}}, codes.InvalidArgument},
		{"unsafe output path", &repb.UpdateActionResultRequest{ActionDigest: d, ActionResult: &repb.ActionResult{OutputFiles: []*repb.OutputFile{{Path: "../escape", Digest: digestOf(nil)}}}}, codes.InvalidArgument},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := c.UpdateActionResult(ctx, tc.req)
			requireActionCacheCode(t, err, tc.code)
		})
	}
	for _, get := range []*repb.GetActionResultRequest{
		{InstanceName: "other", ActionDigest: d},
		{DigestFunction: repb.DigestFunction_SHA1, ActionDigest: d},
		{ActionDigest: &repb.Digest{Hash: "../action"}},
	} {
		_, err := c.GetActionResult(ctx, get)
		requireActionCacheCode(t, err, codes.InvalidArgument)
	}
	_, err := c.GetActionResult(ctx, &repb.GetActionResultRequest{ActionDigest: d})
	requireActionCacheCode(t, err, codes.NotFound)
}

func TestActionCacheChecksTransitiveOutputBlobs(t *testing.T) {
	for _, format := range []string{"tree", "directories", "both"} {
		t.Run(format, func(t *testing.T) {
			s, c := newActionCacheClient(t)
			ctx := t.Context()
			d := storeActionCacheFixture(t, s, cacheableActionFixture(t, s))
			fileData := []byte("nested output")
			file := digestOf(fileData)
			child := &repb.Directory{Files: []*repb.FileNode{{Name: "file", Digest: file}}}
			childDigest := storeActionCacheFixture(t, s, child)
			root := &repb.Directory{Directories: []*repb.DirectoryNode{{Name: "nested", Digest: childDigest}}}
			out := &repb.OutputDirectory{Path: "dir"}
			if format != "directories" {
				out.TreeDigest = storeActionCacheFixture(t, s, &repb.Tree{Root: root, Children: []*repb.Directory{child}})
			}
			if format != "tree" {
				out.RootDirectoryDigest = storeActionCacheFixture(t, s, root)
			}
			if format == "tree" {
				// In Tree format, the embedded child supplies its Directory bytes.
				if err := os.Remove(filepath.Join(s.root, "cas", childDigest.Hash)); err != nil {
					t.Fatal(err)
				}
			}
			update := &repb.UpdateActionResultRequest{ActionDigest: d, ActionResult: &repb.ActionResult{OutputDirectories: []*repb.OutputDirectory{out}}}
			get := &repb.GetActionResultRequest{ActionDigest: d}
			_, err := c.UpdateActionResult(ctx, update)
			requireActionCacheCode(t, err, codes.FailedPrecondition)
			if _, err := s.put(fileData); err != nil {
				t.Fatal(err)
			}
			_, err = c.UpdateActionResult(ctx, update)
			requireActionCacheCode(t, err, codes.OK)
			result, err := c.GetActionResult(ctx, get)
			requireActionCacheCode(t, err, codes.OK)
			if !proto.Equal(result, update.ActionResult) {
				t.Fatalf("get result = %v, want %v", result, update.ActionResult)
			}
			if err := os.Remove(filepath.Join(s.root, "cas", file.Hash)); err != nil {
				t.Fatal(err)
			}
			_, err = c.GetActionResult(ctx, get)
			requireActionCacheCode(t, err, codes.NotFound)
		})
	}
}

func TestActionCacheCancelledReplacementPreservesEntry(t *testing.T) {
	s, c := newActionCacheClient(t)
	ctx := t.Context()
	d := storeActionCacheFixture(t, s, cacheableActionFixture(t, s))
	update := &repb.UpdateActionResultRequest{ActionDigest: d, ActionResult: &repb.ActionResult{StdoutRaw: []byte("old")}}
	old, err := c.UpdateActionResult(ctx, update)
	requireActionCacheCode(t, err, codes.OK)
	update.ActionResult.StdoutRaw = []byte("new")
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	_, err = s.UpdateActionResult(cancelled, update)
	requireActionCacheCode(t, err, codes.Canceled)
	result, err := c.GetActionResult(ctx, &repb.GetActionResultRequest{ActionDigest: d})
	requireActionCacheCode(t, err, codes.OK)
	if !proto.Equal(result, old) {
		t.Fatalf("get result = %v, want %v", result, old)
	}
}

func TestActionCachePublishesCompleteConcurrentUpdates(t *testing.T) {
	s, c := newActionCacheClient(t)
	ctx := t.Context()
	d := storeActionCacheFixture(t, s, cacheableActionFixture(t, s))
	first := &repb.ActionResult{StdoutRaw: bytes.Repeat([]byte("first"), 4096), StderrRaw: []byte("first error")}
	second := &repb.ActionResult{StdoutRaw: bytes.Repeat([]byte("second"), 4096), StderrRaw: []byte("second error")}
	update := func(result *repb.ActionResult) error {
		_, err := c.UpdateActionResult(ctx, &repb.UpdateActionResultRequest{ActionDigest: d, ActionResult: result})
		return err
	}
	if err := update(first); err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	var workers sync.WaitGroup
	for _, result := range []*repb.ActionResult{first, second} {
		workers.Go(func() {
			<-start
			for range 8 {
				if err := update(result); err != nil {
					t.Errorf("update action result: %v", err)
					return
				}
			}
		})
	}
	workers.Go(func() {
		<-start
		for range 16 {
			got, err := c.GetActionResult(ctx, &repb.GetActionResultRequest{ActionDigest: d, InlineStdout: true, InlineStderr: true})
			if err != nil {
				t.Errorf("get action result: %v", err)
				return
			}
			matches := func(want *repb.ActionResult) bool {
				return bytes.Equal(got.StdoutRaw, want.StdoutRaw) && bytes.Equal(got.StderrRaw, want.StderrRaw)
			}
			if !matches(first) && !matches(second) {
				t.Error("get returned a partial action result")
				return
			}
		}
	})
	close(start)
	workers.Wait()
}
