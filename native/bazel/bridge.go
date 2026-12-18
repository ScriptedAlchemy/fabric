package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	repb "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"github.com/bazelbuild/remote-apis/build/bazel/semver"
	"google.golang.org/genproto/googleapis/bytestream"
	"google.golang.org/grpc"
)

type server struct {
	repb.UnimplementedCapabilitiesServer
	repb.UnimplementedExecutionServer
	repb.UnimplementedContentAddressableStorageServer
	repb.UnimplementedActionCacheServer
	bytestream.UnimplementedByteStreamServer
	root, fabric string
	args         []string
	slots        chan struct{}
	ops          operations
}

func (*server) GetCapabilities(_ context.Context, r *repb.GetCapabilitiesRequest) (*repb.ServerCapabilities, error) {
	if err := checkRequest(r.InstanceName, repb.DigestFunction_SHA256); err != nil {
		return nil, err
	}
	return &repb.ServerCapabilities{
		LowApiVersion:         &semver.SemVer{Major: 2},
		HighApiVersion:        &semver.SemVer{Major: 2, Minor: 2},
		ExecutionCapabilities: &repb.ExecutionCapabilities{DigestFunction: repb.DigestFunction_SHA256, ExecEnabled: true},
		CacheCapabilities: &repb.CacheCapabilities{
			DigestFunctions:               []repb.DigestFunction_Value{repb.DigestFunction_SHA256},
			ActionCacheUpdateCapabilities: &repb.ActionCacheUpdateCapabilities{UpdateEnabled: true},
			MaxBatchTotalSizeBytes:        maxBatchTotalSize, MaxCasBlobSizeBytes: maxByteStreamBlob,
			SymlinkAbsolutePathStrategy: repb.SymlinkAbsolutePathStrategy_DISALLOWED,
		},
	}, nil
}

func serve(ctx context.Context) error {
	socket := flag.String("socket", "", "absolute socket path in a private directory")
	jobs := flag.Int("jobs", 1, "maximum simultaneous guest actions")
	root := flag.String("root", "", "guest root archive")
	platform := flag.String("platform", "", "guest platform")
	cpus := flag.Int("cpus", 0, "guest CPUs")
	memory := flag.Int("memory-mib", 0, "guest memory in MiB")
	flag.Parse()
	if flag.NArg() != 0 || !filepath.IsAbs(*socket) || *jobs < 1 || *jobs > 256 || *cpus < 0 || *memory < 0 {
		return errors.New("expected --socket /absolute/path in a private directory, 1 to 256 jobs and nonnegative guest resources")
	}
	dir, err := os.Stat(filepath.Dir(*socket))
	if err != nil {
		return err
	}
	if !dir.IsDir() || dir.Mode().Perm()&0077 != 0 || dir.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return errors.New("the socket directory must belong to you and be private (mode 0700)")
	}
	state, err := os.MkdirTemp(filepath.Dir(*socket), "actions-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(state)
	s := &server{root: state, fabric: os.Getenv("FABRIC_BAZEL_CLI"), slots: make(chan struct{}, *jobs)}
	if s.fabric == "" {
		return errors.New("start this helper with fabric bazel")
	}
	if *root != "" {
		s.args = append(s.args, "--root", *root)
	}
	if *platform != "" {
		s.args = append(s.args, "--platform", *platform)
	}
	if *cpus > 0 {
		s.args = append(s.args, "--cpus", fmt.Sprint(*cpus))
	}
	if *memory > 0 {
		s.args = append(s.args, "--memory-mib", fmt.Sprint(*memory))
	}
	l, err := net.Listen("unix", *socket)
	if err != nil {
		return err
	}
	defer l.Close()
	g := grpc.NewServer(grpc.WaitForHandlers(true))
	repb.RegisterCapabilitiesServer(g, s)
	repb.RegisterContentAddressableStorageServer(g, s)
	repb.RegisterExecutionServer(g, s)
	repb.RegisterActionCacheServer(g, s)
	bytestream.RegisterByteStreamServer(g, s)
	fmt.Printf("Fabric ready at unix:%s\n", *socket)
	go func() { <-ctx.Done(); g.Stop() }()
	err = g.Serve(l)
	g.Stop()
	s.ops.mu.Lock()
	for _, op := range s.ops.byName {
		op.cancel()
	}
	s.ops.mu.Unlock()
	s.ops.active.Wait()
	return err
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := serve(ctx); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
