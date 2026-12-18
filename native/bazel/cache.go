package main

import (
	"context"
	"crypto/rand"
	"errors"
	"io/fs"
	"os"
	"slices"
	"strconv"
	"strings"
	"syscall"

	repb "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

const actionCacheDir = "action-cache"
const actionResultLimit = 4 << 20 // Default gRPC client receive limit.

func actionCacheKey(d *repb.Digest) string {
	return d.Hash + "-" + strconv.FormatInt(d.SizeBytes, 10)
}

func (s *server) openActionCache() (*os.Root, error) {
	state, err := os.OpenRoot(s.root)
	if err != nil {
		return nil, actionCacheIOError(err)
	}
	defer state.Close()
	if err := state.MkdirAll(actionCacheDir, 0o700); err != nil {
		return nil, actionCacheIOError(err)
	}
	cache, err := state.OpenRoot(actionCacheDir)
	if err != nil {
		return nil, actionCacheIOError(err)
	}
	return cache, nil
}

func actionCacheIOError(err error) error {
	if errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.EDQUOT) {
		return status.Errorf(codes.ResourceExhausted, "action cache storage: %v", err)
	}
	return status.Errorf(codes.Internal, "action cache storage: %v", err)
}

func (s *server) GetActionResult(ctx context.Context, req *repb.GetActionResultRequest) (*repb.ActionResult, error) {
	if err := checkRequest(req.GetInstanceName(), req.GetDigestFunction()); err != nil {
		return nil, err
	}
	digest := req.GetActionDigest()
	if err := checkDigest(digest); err != nil {
		return nil, err
	}
	cache, err := s.openActionCache()
	if err != nil {
		return nil, err
	}
	defer cache.Close()
	data, err := cache.ReadFile(actionCacheKey(digest))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, status.Error(codes.NotFound, "action result not found")
	}
	if err != nil {
		return nil, actionCacheIOError(err)
	}
	result := &repb.ActionResult{}
	if len(data) > actionResultLimit || proto.Unmarshal(data, result) != nil || result.ExitCode != 0 {
		return nil, status.Error(codes.NotFound, "invalid cached action result")
	}
	if err := s.checkActionResultOutputs(ctx, result); err != nil {
		switch status.Code(err) {
		case codes.NotFound, codes.InvalidArgument, codes.FailedPrecondition:
			return nil, status.Errorf(codes.NotFound, "cached action result is unavailable: %s", status.Convert(err).Message())
		default:
			return nil, err
		}
	}
	if err := s.inlineActionResult(req, result, len(data)); err != nil {
		return nil, err
	}
	return result, nil
}

func (s *server) UpdateActionResult(ctx context.Context, req *repb.UpdateActionResultRequest) (*repb.ActionResult, error) {
	if err := checkRequest(req.GetInstanceName(), req.GetDigestFunction()); err != nil {
		return nil, err
	}
	digest := req.GetActionDigest()
	if err := checkDigest(digest); err != nil {
		return nil, err
	}
	result := req.GetActionResult()
	if result == nil || result.ExitCode != 0 {
		return nil, status.Error(codes.InvalidArgument, "only successful action results can be cached")
	}
	if req.GetResultsCachePolicy().GetPriority() != 0 {
		return nil, status.Error(codes.InvalidArgument, "cache priorities are unsupported")
	}
	if err := ctx.Err(); err != nil {
		return nil, status.FromContextError(err).Err()
	}
	action := &repb.Action{}
	if err := s.load(digest, action); err != nil {
		return nil, err
	}
	if action.DoNotCache {
		return nil, status.Error(codes.FailedPrecondition, "the action disallows caching")
	}
	if err := s.load(action.CommandDigest, &repb.Command{}); err != nil {
		return nil, err
	}
	result = proto.CloneOf(result)
	if err := s.storeInlineActionOutputs(result); err != nil {
		return nil, err
	}
	if err := s.checkActionResultOutputs(ctx, result); err != nil {
		return nil, actionCacheUpdateError(err)
	}
	data, err := proto.Marshal(result)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "encode action result: %v", err)
	}
	if len(data) > actionResultLimit {
		return nil, status.Error(codes.ResourceExhausted, "action result exceeds the gRPC message limit")
	}
	if err := s.publishActionResult(ctx, digest, data); err != nil {
		return nil, err
	}
	return result, nil
}

func actionCacheUpdateError(err error) error {
	if status.Code(err) == codes.NotFound {
		return status.Error(codes.FailedPrecondition, status.Convert(err).Message())
	}
	return err
}

func (s *server) publishActionResult(ctx context.Context, digest *repb.Digest, data []byte) error {
	cache, err := s.openActionCache()
	if err != nil {
		return err
	}
	defer cache.Close()
	tmp := ".tmp-" + rand.Text()
	f, err := cache.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return actionCacheIOError(err)
	}
	defer cache.Remove(tmp)
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return actionCacheIOError(err)
	}
	if err := ctx.Err(); err != nil {
		return status.FromContextError(err).Err()
	}
	if err := cache.Rename(tmp, actionCacheKey(digest)); err != nil {
		return actionCacheIOError(err)
	}
	return nil
}

func (s *server) storeInlineActionOutputs(result *repb.ActionResult) error {
	store := func(data *[]byte, digest **repb.Digest) error {
		if len(*data) == 0 {
			return nil
		}
		actual := digestOf(*data)
		if d := *digest; d != nil && (d.Hash != actual.Hash || d.SizeBytes != actual.SizeBytes) {
			return status.Error(codes.InvalidArgument, "inline output does not match its digest")
		}
		d, err := s.put(*data)
		if err != nil {
			return err
		}
		*data, *digest = nil, d
		return nil
	}
	if err := store(&result.StdoutRaw, &result.StdoutDigest); err != nil {
		return err
	}
	if err := store(&result.StderrRaw, &result.StderrDigest); err != nil {
		return err
	}
	for _, output := range result.OutputFiles {
		if output == nil {
			return status.Error(codes.InvalidArgument, "missing output file")
		}
		if err := store(&output.Contents, &output.Digest); err != nil {
			return err
		}
	}
	return nil
}

func (s *server) inlineActionResult(req *repb.GetActionResultRequest, result *repb.ActionResult, size int) error {
	remaining := int64(actionResultLimit - size)
	inline := func(d *repb.Digest, dest *[]byte) error {
		if d == nil || d.SizeBytes > remaining-10 {
			return nil
		}
		data, err := s.get(d)
		if err != nil {
			return err
		}
		*dest = data
		remaining -= int64(len(data)) + 10
		return nil
	}
	if req.GetInlineStdout() {
		if err := inline(result.StdoutDigest, &result.StdoutRaw); err != nil {
			return err
		}
	}
	if req.GetInlineStderr() {
		if err := inline(result.StderrDigest, &result.StderrRaw); err != nil {
			return err
		}
	}
	paths := req.GetInlineOutputFiles()
	for _, output := range result.OutputFiles {
		if !slices.Contains(paths, output.Path) {
			continue
		}
		if err := inline(output.Digest, &output.Contents); err != nil {
			return err
		}
	}
	return nil
}

func (s *server) checkActionResultOutputs(ctx context.Context, result *repb.ActionResult) error {
	if err := ctx.Err(); err != nil {
		return status.FromContextError(err).Err()
	}
	seenBlobs := map[string]bool{}
	checkBlob := func(d *repb.Digest) error {
		if err := ctx.Err(); err != nil {
			return status.FromContextError(err).Err()
		}
		if err := checkDigest(d); err != nil {
			return err
		}
		key := actionCacheKey(d)
		if seenBlobs[key] {
			return nil
		}
		if _, err := s.get(d); err != nil {
			return err
		}
		seenBlobs[key] = true
		return nil
	}
	for _, d := range []*repb.Digest{result.StdoutDigest, result.StderrDigest} {
		if d != nil {
			if err := checkBlob(d); err != nil {
				return err
			}
		}
	}
	for _, output := range result.OutputFiles {
		if err := checkCachedOutputPath(output.GetPath()); err != nil {
			return err
		}
		if err := checkBlob(output.Digest); err != nil {
			return err
		}
	}
	if len(result.OutputSymlinks)+len(result.OutputFileSymlinks)+len(result.OutputDirectorySymlinks) > 0 {
		return status.Error(codes.InvalidArgument, "output symlinks are unsupported")
	}
	for _, output := range result.OutputDirectories {
		if output.GetTreeDigest() == nil && output.GetRootDirectoryDigest() == nil {
			return status.Error(codes.InvalidArgument, "output directory has no digest")
		}
		if output.Path != "" {
			if err := checkCachedOutputPath(output.Path); err != nil {
				return err
			}
		}
		if err := s.checkCachedOutputDirectory(ctx, output, checkBlob); err != nil {
			return err
		}
	}
	return nil
}

func checkCachedOutputPath(name string) error {
	if !validOutputPath(name) {
		return status.Errorf(codes.InvalidArgument, "invalid output path %q", name)
	}
	return nil
}

func (s *server) checkCachedOutputDirectory(ctx context.Context, output *repb.OutputDirectory, checkBlob func(*repb.Digest) error) error {
	if output.TreeDigest != nil {
		tree := &repb.Tree{}
		if err := s.load(output.TreeDigest, tree); err != nil {
			return err
		}
		if err := checkCachedTree(tree, output.RootDirectoryDigest, checkBlob); err != nil {
			return err
		}
	}
	if output.RootDirectoryDigest == nil {
		return nil
	}
	var pending []*repb.Digest
	seen := map[string]bool{}
	enqueue := func(d *repb.Digest) error {
		if err := checkDigest(d); err != nil {
			return err
		}
		key := actionCacheKey(d)
		if !seen[key] {
			seen[key] = true
			pending = append(pending, d)
		}
		return nil
	}
	if err := enqueue(output.RootDirectoryDigest); err != nil {
		return err
	}
	for len(pending) > 0 {
		if err := ctx.Err(); err != nil {
			return status.FromContextError(err).Err()
		}
		d := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		dir := &repb.Directory{}
		if err := s.load(d, dir); err != nil {
			return err
		}
		if err := checkCachedDirectoryEntries(dir, checkBlob, enqueue); err != nil {
			return err
		}
	}
	return nil
}

func checkCachedTree(tree *repb.Tree, rootDigest *repb.Digest, checkBlob func(*repb.Digest) error) error {
	if tree.Root == nil {
		return status.Error(codes.FailedPrecondition, "output tree has no root")
	}
	if rootDigest != nil {
		data, err := (proto.MarshalOptions{Deterministic: true}).Marshal(tree.Root)
		if err != nil || actionCacheKey(digestOf(data)) != actionCacheKey(rootDigest) {
			return status.Error(codes.FailedPrecondition, "output tree does not match its root directory digest")
		}
	}
	children := make(map[string]bool, len(tree.Children))
	for _, child := range tree.Children {
		data, err := (proto.MarshalOptions{Deterministic: true}).Marshal(child)
		if err != nil {
			return status.Errorf(codes.FailedPrecondition, "encode output tree directory: %v", err)
		}
		children[actionCacheKey(digestOf(data))] = true
	}
	checkChild := func(d *repb.Digest) error {
		if err := checkDigest(d); err != nil {
			return err
		}
		if !children[actionCacheKey(d)] {
			return status.Errorf(codes.FailedPrecondition, "output tree is missing directory %s", d.Hash)
		}
		return nil
	}
	if err := checkCachedDirectoryEntries(tree.Root, checkBlob, checkChild); err != nil {
		return err
	}
	for _, child := range tree.Children {
		if err := checkCachedDirectoryEntries(child, checkBlob, checkChild); err != nil {
			return err
		}
	}
	return nil
}

func checkCachedDirectoryEntries(dir *repb.Directory, checkBlob, checkChild func(*repb.Digest) error) error {
	checkName := func(name string) error {
		if strings.Contains(name, "/") {
			return status.Errorf(codes.InvalidArgument, "invalid directory entry %q", name)
		}
		return checkCachedOutputPath(name)
	}
	for _, file := range dir.Files {
		if err := checkName(file.Name); err != nil {
			return err
		}
		if err := checkBlob(file.Digest); err != nil {
			return err
		}
	}
	for _, child := range dir.Directories {
		if err := checkName(child.Name); err != nil {
			return err
		}
		if err := checkChild(child.Digest); err != nil {
			return err
		}
	}
	if len(dir.Symlinks) > 0 {
		return status.Error(codes.InvalidArgument, "output symlinks are unsupported")
	}
	return nil
}
