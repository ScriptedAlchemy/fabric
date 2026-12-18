package main

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"slices"
	"strings"

	repb "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"golang.org/x/sys/unix"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

type outputKind uint8

const (
	anyOutput outputKind = iota
	fileOutput
	directoryOutput
)

type declaredOutput struct {
	path string
	kind outputKind
}

func (s *server) collect(root string, c *repb.Command) (*repb.ActionResult, error) {
	workingDir := c.GetWorkingDirectory()
	if workingDir != "" && !validOutputPath(workingDir) {
		return nil, status.Errorf(codes.InvalidArgument, "invalid working directory %q", workingDir)
	}
	if len(c.GetOutputNodeProperties()) != 0 {
		return nil, status.Error(codes.InvalidArgument, "output node properties are unsupported")
	}
	outputs, err := declaredOutputs(c)
	if err != nil {
		return nil, err
	}
	execRoot, err := os.OpenRoot(root)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "open execroot: %v", err)
	}
	defer execRoot.Close()
	rootDir, err := execRoot.Open(".")
	if err != nil {
		return nil, status.Errorf(codes.Internal, "open execroot directory: %v", err)
	}
	defer rootDir.Close()
	work, err := openOutputDirectory(rootDir, workingDir)
	if err != nil {
		return nil, outputAccessError("working directory", workingDir, err)
	}
	defer work.Close()

	result := &repb.ActionResult{}
	for _, output := range outputs {
		if err := s.collectOutput(work, output, c.GetOutputDirectoryFormat(), result); err != nil {
			return nil, outputAccessError("output", output.path, err)
		}
	}
	return result, nil
}

func declaredOutputs(c *repb.Command) ([]declaredOutput, error) {
	var outputs []declaredOutput
	if len(c.GetOutputPaths()) != 0 {
		for _, name := range c.GetOutputPaths() {
			outputs = append(outputs, declaredOutput{path: name, kind: anyOutput})
		}
	} else {
		for _, name := range c.GetOutputFiles() {
			outputs = append(outputs, declaredOutput{path: name, kind: fileOutput})
		}
		for _, name := range c.GetOutputDirectories() {
			outputs = append(outputs, declaredOutput{path: name, kind: directoryOutput})
		}
	}
	slices.SortFunc(outputs, func(a, b declaredOutput) int { return strings.Compare(a.path, b.path) })
	kinds := make(map[string]outputKind, len(outputs))
	for _, output := range outputs {
		if !validOutputPath(output.path) && (output.path != "" || output.kind != directoryOutput) {
			return nil, status.Errorf(codes.InvalidArgument, "invalid output path %q", output.path)
		}
		if _, exists := kinds[output.path]; exists {
			return nil, status.Errorf(codes.InvalidArgument, "duplicate output path %q", output.path)
		}
		if output.kind == fileOutput {
			for parent := path.Dir(output.path); parent != "."; parent = path.Dir(parent) {
				if kinds[parent] == fileOutput {
					return nil, status.Errorf(codes.InvalidArgument, "output file %q is a parent of %q", parent, output.path)
				}
			}
		}
		kinds[output.path] = output.kind
	}
	return outputs, nil
}

func validOutputPath(name string) bool {
	return fs.ValidPath(name) && name != "." && !strings.ContainsAny(name, "\\\x00")
}

func outputAccessError(kind, name string, err error) error {
	if _, ok := status.FromError(err); ok {
		return fmt.Errorf("%s %q: %w", kind, name, err)
	}
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, unix.ENOTDIR) || errors.Is(err, unix.ELOOP) {
		return status.Errorf(codes.FailedPrecondition, "%s %q: %v", kind, name, err)
	}
	return status.Errorf(codes.Internal, "%s %q: %v", kind, name, err)
}

func openOutputDirectory(root *os.File, name string) (*os.File, error) {
	if name == "" {
		name = "."
	}
	dir := root
	for part := range strings.SplitSeq(name, "/") {
		next, err := openOutputChild(dir, part, unix.O_DIRECTORY)
		if dir != root {
			dir.Close()
		}
		if err != nil {
			return nil, err
		}
		dir = next
	}
	return dir, nil
}

func openOutputChild(parent *os.File, name string, flags int) (*os.File, error) {
	// Each open is relative to an already-open directory and takes one component.
	// os.Root supplies the initial anchor but follows links within that root.
	for {
		fd, err := unix.Openat(int(parent.Fd()), name, flags|unix.O_RDONLY|unix.O_CLOEXEC|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_NOCTTY, 0)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		if err != nil {
			return nil, &fs.PathError{Op: "openat", Path: name, Err: err}
		}
		return os.NewFile(uintptr(fd), name), nil
	}
}

func openOutputNode(parent *os.File, name string, kind outputKind) (*os.File, os.FileInfo, error) {
	var stat unix.Stat_t
	if err := unix.Fstatat(int(parent.Fd()), name, &stat, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return nil, nil, &fs.PathError{Op: "fstatat", Path: name, Err: err}
	}
	var flags int
	switch stat.Mode & unix.S_IFMT {
	case unix.S_IFDIR:
		if kind == fileOutput {
			return nil, nil, status.Error(codes.FailedPrecondition, "expected a regular file")
		}
		flags = unix.O_DIRECTORY
	case unix.S_IFREG:
		if kind == directoryOutput {
			return nil, nil, status.Error(codes.FailedPrecondition, "expected a directory")
		}
	case unix.S_IFLNK:
		return nil, nil, status.Errorf(codes.FailedPrecondition, "output symlink %q is unsupported", name)
	default:
		return nil, nil, status.Errorf(codes.FailedPrecondition, "unsupported output node %q", name)
	}
	node, err := openOutputChild(parent, name, flags)
	if err != nil {
		return nil, nil, err
	}
	info, err := node.Stat()
	if err != nil {
		node.Close()
		return nil, nil, err
	}
	if flags == 0 && !info.Mode().IsRegular() {
		node.Close()
		return nil, nil, status.Errorf(codes.FailedPrecondition, "output node %q changed type", name)
	}
	return node, info, nil
}

func (s *server) collectOutput(work *os.File, output declaredOutput, format repb.Command_OutputDirectoryFormat, result *repb.ActionResult) error {
	parentPath, name := path.Split(output.path)
	if name == "" {
		name = "."
	}
	parent, err := openOutputDirectory(work, strings.TrimSuffix(parentPath, "/"))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer parent.Close()
	node, info, err := openOutputNode(parent, name, output.kind)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer node.Close()
	if info.Mode().IsRegular() {
		digest, err := s.putOutputFile(node, info.Size())
		if err != nil {
			return err
		}
		result.OutputFiles = append(result.OutputFiles, &repb.OutputFile{
			Path: output.path, Digest: digest, IsExecutable: info.Mode()&0o111 != 0,
		})
		return nil
	}

	directory := &repb.OutputDirectory{Path: output.path}
	tree := &repb.Tree{}
	tree.Root, err = s.collectOutputTree(node, tree, make(map[string]struct{}))
	if err != nil {
		return err
	}
	if format == repb.Command_DIRECTORY_ONLY || format == repb.Command_TREE_AND_DIRECTORY {
		directory.RootDirectoryDigest, err = s.putOutputProto(tree.Root)
		if err != nil {
			return err
		}
	}
	if format != repb.Command_DIRECTORY_ONLY {
		// The walk records children before parents. Reverse that order for a
		// topologically sorted Tree, including subtrees referenced more than once.
		slices.Reverse(tree.Children)
		directory.TreeDigest, err = s.putOutputProto(tree)
		if err != nil {
			return err
		}
		directory.IsTopologicallySorted = true
	}
	result.OutputDirectories = append(result.OutputDirectories, directory)
	return nil
}

func (s *server) collectOutputTree(root *os.File, tree *repb.Tree, seen map[string]struct{}) (*repb.Directory, error) {
	entries, err := root.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	slices.SortFunc(entries, func(a, b os.DirEntry) int { return strings.Compare(a.Name(), b.Name()) })
	directory := &repb.Directory{}
	for _, entry := range entries {
		name := entry.Name()
		if !validOutputPath(name) {
			return nil, status.Errorf(codes.FailedPrecondition, "invalid output node name %q", name)
		}
		if err := s.collectOutputTreeEntry(root, name, directory, tree, seen); err != nil {
			return nil, fmt.Errorf("node %q: %w", name, err)
		}
	}
	return directory, nil
}

func (s *server) collectOutputTreeEntry(root *os.File, name string, directory *repb.Directory, tree *repb.Tree, seen map[string]struct{}) error {
	node, info, err := openOutputNode(root, name, anyOutput)
	if err != nil {
		return err
	}
	defer node.Close()
	if info.Mode().IsRegular() {
		digest, err := s.putOutputFile(node, info.Size())
		if err != nil {
			return err
		}
		directory.Files = append(directory.Files, &repb.FileNode{Name: name, Digest: digest, IsExecutable: info.Mode()&0o111 != 0})
		return nil
	}
	child, err := s.collectOutputTree(node, tree, seen)
	if err != nil {
		return err
	}
	digest, err := s.putOutputProto(child)
	if err != nil {
		return err
	}
	directory.Directories = append(directory.Directories, &repb.DirectoryNode{Name: name, Digest: digest})
	if _, exists := seen[digest.GetHash()]; !exists {
		seen[digest.GetHash()] = struct{}{}
		tree.Children = append(tree.Children, child)
	}
	return nil
}

func (s *server) putOutputFile(file *os.File, size int64) (*repb.Digest, error) {
	if size > maxByteStreamBlob {
		return nil, status.Errorf(codes.ResourceExhausted, "output file %q exceeds the CAS blob size limit", file.Name())
	}
	data, err := io.ReadAll(io.LimitReader(file, maxByteStreamBlob+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxByteStreamBlob {
		return nil, status.Errorf(codes.ResourceExhausted, "output file %q exceeds the CAS blob size limit", file.Name())
	}
	return s.put(data)
}

func (s *server) putOutputProto(message proto.Message) (*repb.Digest, error) {
	data, err := (proto.MarshalOptions{Deterministic: true}).Marshal(message)
	if err != nil {
		return nil, err
	}
	return s.put(data)
}
