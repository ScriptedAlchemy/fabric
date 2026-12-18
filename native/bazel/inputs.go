package main

import (
	"fmt"
	"os"
	"path"
	"strings"

	repb "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"google.golang.org/genproto/googleapis/rpc/errdetails"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

const (
	// maxInputDepth bounds directory nesting below the input root.
	maxInputDepth = 256
	// maxInputNodes bounds the files and directories an input root expands
	// to, counting a directory once for every place it appears.
	maxInputNodes = 1 << 20
	// maxInputBytes bounds the file bytes an input root expands to.
	maxInputBytes = 16 << 30
	// maxInputDirectory bounds one encoded Directory message.
	maxInputDirectory = 16 << 20
	// maxInputDirectories bounds the encoded bytes of the distinct
	// Directory messages, which stay in memory while the tree is written.
	maxInputDirectories = 256 << 20
)

// inputDir is one distinct Directory of an input tree with the totals of the
// tree it expands to. A directory still being loaded has done unset, so
// meeting it again is a cycle.
type inputDir struct {
	dir    *repb.Directory
	done   bool
	nodes  int64
	bytes  int64
	height int
}

// inputTree loads each distinct Directory once, keyed by digest.
type inputTree struct {
	s        *server
	dirs     map[string]*inputDir
	dirBytes int64
}

func inputKey(d *repb.Digest) string {
	return fmt.Sprintf("%s/%d", d.Hash, d.SizeBytes)
}

// fetchInput reads a blob of the input tree. A missing blob is
// FAILED_PRECONDITION with a MISSING violation, so the client uploads it and
// retries the action.
func (s *server) fetchInput(d *repb.Digest) ([]byte, error) {
	data, err := s.get(d)
	if status.Code(err) != codes.NotFound {
		return data, err
	}
	subject := "blobs/" + inputKey(d)
	st, derr := status.New(codes.FailedPrecondition, "missing input "+subject).WithDetails(&errdetails.PreconditionFailure{
		Violations: []*errdetails.PreconditionFailure_Violation{{Type: "MISSING", Subject: subject}},
	})
	if derr != nil {
		return nil, status.Errorf(codes.Internal, "describe missing input %s: %v", subject, derr)
	}
	return nil, st.Err()
}

func checkInputName(name string) error {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\x00") {
		return status.Errorf(codes.InvalidArgument, "input name %q is not a single path component", name)
	}
	return nil
}

func checkNodeProperties(name string, p *repb.NodeProperties) error {
	if len(p.GetProperties()) > 0 || p.GetMtime() != nil || p.GetUnixMode() != nil {
		return status.Errorf(codes.InvalidArgument, "input %q sets node properties, which are not supported", name)
	}
	return nil
}

// checkDirectory refuses names that are not one path component, names used
// twice, symlinks, node properties and invalid digests.
func checkDirectory(dir *repb.Directory) error {
	if len(dir.Symlinks) > 0 {
		return status.Errorf(codes.InvalidArgument, "input symlink %q is not supported", dir.Symlinks[0].Name)
	}
	if err := checkNodeProperties(".", dir.NodeProperties); err != nil {
		return err
	}
	names := make(map[string]bool, len(dir.Files)+len(dir.Directories))
	check := func(name string, d *repb.Digest) error {
		if err := checkInputName(name); err != nil {
			return err
		}
		if names[name] {
			return status.Errorf(codes.InvalidArgument, "input name %q appears twice in one directory", name)
		}
		names[name] = true
		if err := checkDigest(d); err != nil {
			return status.Errorf(codes.InvalidArgument, "input %q: %s", name, status.Convert(err).Message())
		}
		return nil
	}
	for _, f := range dir.Files {
		if err := check(f.Name, f.Digest); err != nil {
			return err
		}
		if err := checkNodeProperties(f.Name, f.NodeProperties); err != nil {
			return err
		}
	}
	for _, d := range dir.Directories {
		if err := check(d.Name, d.Digest); err != nil {
			return err
		}
	}
	return nil
}

// load reads and checks the Directory d at depth below the input root, with
// every directory beneath it, and totals what it expands to. Each total is
// checked against its limit as it grows, so no sum overflows.
func (t *inputTree) load(d *repb.Digest, depth int) (*inputDir, error) {
	if depth > maxInputDepth {
		return nil, status.Errorf(codes.InvalidArgument, "input tree is deeper than %d directories", maxInputDepth)
	}
	key := inputKey(d)
	if info, ok := t.dirs[key]; ok {
		if !info.done {
			return nil, status.Errorf(codes.InvalidArgument, "input directory %s contains itself", key)
		}
		if depth+info.height > maxInputDepth {
			return nil, status.Errorf(codes.InvalidArgument, "input tree is deeper than %d directories", maxInputDepth)
		}
		return info, nil
	}
	if d.SizeBytes > maxInputDirectory {
		return nil, status.Errorf(codes.ResourceExhausted, "input directory %s is larger than %d bytes", key, maxInputDirectory)
	}
	if t.dirBytes += d.SizeBytes; t.dirBytes > maxInputDirectories {
		return nil, status.Errorf(codes.ResourceExhausted, "input directories exceed %d bytes", maxInputDirectories)
	}
	data, err := t.s.fetchInput(d)
	if err != nil {
		return nil, err
	}
	dir := &repb.Directory{}
	if err := proto.Unmarshal(data, dir); err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "input blob %s is not a Directory: %v", key, err)
	}
	if err := checkDirectory(dir); err != nil {
		return nil, err
	}
	info := &inputDir{dir: dir, nodes: 1}
	t.dirs[key] = info
	grow := func(nodes, bytes int64) error {
		info.nodes += nodes
		info.bytes += bytes
		if info.nodes > maxInputNodes {
			return status.Errorf(codes.ResourceExhausted, "input tree has more than %d files and directories", maxInputNodes)
		}
		if info.bytes > maxInputBytes {
			return status.Errorf(codes.ResourceExhausted, "input files exceed %d bytes", maxInputBytes)
		}
		return nil
	}
	for _, f := range dir.Files {
		if err := grow(1, f.Digest.SizeBytes); err != nil {
			return nil, err
		}
	}
	for _, sub := range dir.Directories {
		child, err := t.load(sub.Digest, depth+1)
		if err != nil {
			return nil, err
		}
		if err := grow(child.nodes, child.bytes); err != nil {
			return nil, err
		}
		info.height = max(info.height, child.height+1)
	}
	info.done = true
	return info, nil
}

// write creates the contents of dir at name inside r. Directories are 0755 so
// the action can create outputs beside its inputs; files are read-only, and
// executable files are 0555.
func (t *inputTree) write(r *os.Root, name string, dir *repb.Directory) error {
	for _, f := range dir.Files {
		data, err := t.s.fetchInput(f.Digest)
		if err != nil {
			return err
		}
		file := path.Join(name, f.Name)
		mode := os.FileMode(0o444)
		if f.IsExecutable {
			mode = 0o555
		}
		if err := r.WriteFile(file, data, 0o600); err != nil {
			return status.Errorf(codes.Internal, "write input %s: %v", file, err)
		}
		if err := r.Chmod(file, mode); err != nil {
			return status.Errorf(codes.Internal, "set mode of input %s: %v", file, err)
		}
	}
	for _, sub := range dir.Directories {
		child := path.Join(name, sub.Name)
		if err := r.Mkdir(child, 0o700); err != nil {
			return status.Errorf(codes.Internal, "create input directory %s: %v", child, err)
		}
		if err := r.Chmod(child, 0o755); err != nil {
			return status.Errorf(codes.Internal, "set mode of input directory %s: %v", child, err)
		}
		if err := t.write(r, child, t.dirs[inputKey(sub.Digest)].dir); err != nil {
			return err
		}
	}
	return nil
}

// materialize writes the input tree whose root Directory is d into root,
// which must be an existing empty directory. The whole tree is loaded and
// checked before anything is written, and every write stays beneath root.
func (s *server) materialize(root string, d *repb.Digest) error {
	if err := checkDigest(d); err != nil {
		return err
	}
	t := &inputTree{s: s, dirs: map[string]*inputDir{}}
	top, err := t.load(d, 0)
	if err != nil {
		return err
	}
	r, err := os.OpenRoot(root)
	if err != nil {
		return status.Errorf(codes.Internal, "open input root: %v", err)
	}
	defer r.Close()
	entries, err := os.ReadDir(root)
	if err != nil {
		return status.Errorf(codes.Internal, "read input root: %v", err)
	}
	if len(entries) > 0 {
		return status.Errorf(codes.Internal, "input root %s is not empty", root)
	}
	return t.write(r, ".", top.dir)
}
