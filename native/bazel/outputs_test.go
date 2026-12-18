package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"

	repb "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"golang.org/x/sys/unix"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

func writeCollectedFile(t *testing.T, root, name string, data []byte, mode os.FileMode) {
	t.Helper()
	name = filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(name), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(name, data, mode); err != nil {
		t.Fatal(err)
	}
}

func readCollectedBlob(t *testing.T, s *server, digest *repb.Digest) []byte {
	t.Helper()
	data, err := s.get(digest)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(data)
	if digest.GetHash() != hex.EncodeToString(sum[:]) || digest.GetSizeBytes() != int64(len(data)) {
		t.Fatalf("incorrect digest %v for %x", digest, data)
	}
	return data
}

func TestCollectOutputPathsAndTree(t *testing.T) {
	s := &server{root: t.TempDir()}
	root := t.TempDir()
	binary := []byte{0, 0xff, 10}
	writeCollectedFile(t, root, "a", []byte("wrong working directory"), 0o644)
	writeCollectedFile(t, root, "pkg/work/a", binary, 0o755)
	writeCollectedFile(t, root, "pkg/work/z", nil, 0o644)
	writeCollectedFile(t, root, "pkg/work/tree/z.txt", nil, 0o644)
	writeCollectedFile(t, root, "pkg/work/tree/a.txt", []byte("first"), 0o644)
	writeCollectedFile(t, root, "pkg/work/tree/b/shared/bin", binary, 0o755)
	writeCollectedFile(t, root, "pkg/work/tree/a/shared/bin", binary, 0o755)
	if err := os.Mkdir(filepath.Join(root, "pkg/work/tree/empty"), 0o755); err != nil {
		t.Fatal(err)
	}
	command := &repb.Command{
		WorkingDirectory: "pkg/work", OutputPaths: []string{"z", "tree", "missing", "missing-parent/absent", "a"},
		OutputFiles: []string{"../ignored"}, OutputDirectories: []string{"also-ignored"},
		OutputDirectoryFormat: repb.Command_TREE_AND_DIRECTORY,
	}
	result, err := s.collect(root, command)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.OutputFiles) != 2 || result.OutputFiles[0].Path != "a" || result.OutputFiles[1].Path != "z" ||
		!result.OutputFiles[0].IsExecutable || result.OutputFiles[1].IsExecutable {
		t.Fatalf("unexpected output files: %v", result.OutputFiles)
	}
	if got := readCollectedBlob(t, s, result.OutputFiles[0].Digest); !bytes.Equal(got, binary) {
		t.Fatalf("output a: got %x, want %x", got, binary)
	}
	if got := readCollectedBlob(t, s, result.OutputFiles[1].Digest); len(got) != 0 {
		t.Fatalf("output z: got %x, want an empty blob", got)
	}
	if len(result.OutputDirectories) != 1 || result.OutputDirectories[0].Path != "tree" || !result.OutputDirectories[0].IsTopologicallySorted {
		t.Fatalf("unexpected output directories: %v", result.OutputDirectories)
	}
	output := result.OutputDirectories[0]
	tree := &repb.Tree{}
	if err := proto.Unmarshal(readCollectedBlob(t, s, output.TreeDigest), tree); err != nil {
		t.Fatal(err)
	}
	var standalone repb.Directory
	if err := proto.Unmarshal(readCollectedBlob(t, s, output.RootDirectoryDigest), &standalone); err != nil {
		t.Fatal(err)
	}
	if !proto.Equal(&standalone, tree.Root) {
		t.Fatalf("root directory CAS and Tree root differ: %v and %v", &standalone, tree.Root)
	}
	if len(tree.Root.Files) != 2 || tree.Root.Files[0].Name != "a.txt" || tree.Root.Files[1].Name != "z.txt" {
		t.Fatalf("unexpected tree root files: %v", tree.Root.Files)
	}
	if got := readCollectedBlob(t, s, tree.Root.Files[0].Digest); string(got) != "first" {
		t.Fatalf("output tree/a.txt: got %q, want first", got)
	}
	dirs := tree.Root.Directories
	if len(dirs) != 3 || dirs[0].Name != "a" || dirs[1].Name != "b" || dirs[2].Name != "empty" || !proto.Equal(dirs[0].Digest, dirs[1].Digest) {
		t.Fatalf("unexpected tree directories: %v", dirs)
	}
	children := tree.Children
	if len(children) != 3 {
		t.Fatalf("unexpected tree children: %v", children)
	}
	positions := make(map[string]int)
	for i, child := range children {
		data, err := proto.Marshal(child)
		if err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(data)
		hash := hex.EncodeToString(sum[:])
		positions[hash] = i + 1
		if got := readCollectedBlob(t, s, &repb.Digest{Hash: hash, SizeBytes: int64(len(data))}); !bytes.Equal(got, data) {
			t.Fatalf("directory CAS entry %d differs from Tree", i)
		}
	}
	branchIndex := positions[dirs[0].Digest.GetHash()]
	emptyIndex := positions[dirs[2].Digest.GetHash()]
	if branchIndex == 0 || emptyIndex == 0 || !proto.Equal(children[emptyIndex-1], &repb.Directory{}) {
		t.Fatalf("missing branch or empty directory: %v", tree)
	}
	branch := children[branchIndex-1]
	if len(branch.Directories) != 1 || branch.Directories[0].Name != "shared" {
		t.Fatalf("unexpected branch: %v", branch)
	}
	leafIndex := positions[branch.Directories[0].Digest.GetHash()]
	if leafIndex <= branchIndex {
		t.Fatalf("Tree does not place the shared directory after its parent: %v", tree)
	}
	leaf := children[leafIndex-1]
	if len(leaf.Files) != 1 || leaf.Files[0].Name != "bin" || !leaf.Files[0].IsExecutable {
		t.Fatalf("unexpected leaf: %v", leaf)
	}
	if got := readCollectedBlob(t, s, leaf.Files[0].Digest); !bytes.Equal(got, binary) {
		t.Fatalf("output tree/a/shared/bin: got %x, want %x", got, binary)
	}
	command.OutputPaths = []string{"a", "missing", "tree", "z"}
	again, err := s.collect(root, command)
	if err != nil {
		t.Fatal(err)
	}
	if !proto.Equal(result, again) {
		t.Fatalf("repeated collection changed results: %v and %v", result, again)
	}
}

func TestCollectLegacyOutputs(t *testing.T) {
	s := &server{root: t.TempDir()}
	root := t.TempDir()
	writeCollectedFile(t, root, "unrelated", nil, 0o644)
	writeCollectedFile(t, root, "work/generated/result", []byte("legacy file"), 0o644)
	for _, test := range []struct {
		name   string
		format repb.Command_OutputDirectoryFormat
	}{
		{name: "tree", format: repb.Command_TREE_ONLY},
		{name: "directory", format: repb.Command_DIRECTORY_ONLY},
	} {
		t.Run(test.name, func(t *testing.T) {
			result, err := s.collect(root, &repb.Command{
				WorkingDirectory: "work", OutputFiles: []string{"generated/result", "missing"},
				OutputDirectories: []string{"", "absent"}, OutputDirectoryFormat: test.format,
			})
			if err != nil {
				t.Fatal(err)
			}
			if len(result.OutputFiles) != 1 || result.OutputFiles[0].Path != "generated/result" || len(result.OutputDirectories) != 1 || result.OutputDirectories[0].Path != "" {
				t.Fatalf("unexpected legacy outputs: %v", result)
			}
			if got := readCollectedBlob(t, s, result.OutputFiles[0].Digest); string(got) != "legacy file" {
				t.Fatalf("legacy output file: got %q", got)
			}
			output := result.OutputDirectories[0]
			var dir *repb.Directory
			if test.format == repb.Command_DIRECTORY_ONLY {
				if output.TreeDigest != nil {
					t.Fatalf("unexpected legacy Tree digest: %v", output)
				}
				dir = &repb.Directory{}
				if err := proto.Unmarshal(readCollectedBlob(t, s, output.RootDirectoryDigest), dir); err != nil {
					t.Fatal(err)
				}
			} else {
				if output.RootDirectoryDigest != nil {
					t.Fatalf("unexpected legacy Directory digest: %v", output)
				}
				var tree repb.Tree
				if err := proto.Unmarshal(readCollectedBlob(t, s, output.TreeDigest), &tree); err != nil {
					t.Fatal(err)
				}
				dir = tree.Root
			}
			if len(dir.GetFiles()) != 0 || len(dir.GetDirectories()) != 1 || dir.Directories[0].Name != "generated" {
				t.Fatalf("legacy working directory output captured unexpected paths: %v", dir)
			}
		})
	}
}

func TestCollectRejectsUnsafeOutputs(t *testing.T) {
	s := &server{root: t.TempDir()}
	root := t.TempDir()
	outside := t.TempDir()
	writeCollectedFile(t, outside, "secret", []byte("outside"), 0o644)
	writeCollectedFile(t, root, "real/secret", []byte("inside"), 0o644)
	writeCollectedFile(t, root, "tree/regular", nil, 0o644)
	writeCollectedFile(t, root, "oversized", nil, 0o644)
	if err := os.Truncate(filepath.Join(root, "oversized"), maxByteStreamBlob+1); err != nil {
		t.Fatal(err)
	}
	for link, target := range map[string]string{
		"absolute-link": outside, "inside-link": "real", "file-link": "real/secret",
		"tree/link": filepath.Join(outside, "secret"),
	} {
		if err := os.Symlink(target, filepath.Join(root, link)); err != nil {
			t.Fatal(err)
		}
	}
	if err := unix.Mkfifo(filepath.Join(root, "pipe"), 0o600); err != nil {
		t.Fatal(err)
	}
	invalid := codes.InvalidArgument
	refused := codes.FailedPrecondition
	for _, test := range []struct {
		name string
		cmd  *repb.Command
		code codes.Code
	}{
		{name: "absolute", cmd: &repb.Command{OutputPaths: []string{filepath.Join(outside, "secret")}}, code: invalid},
		{name: "parent", cmd: &repb.Command{OutputPaths: []string{"../secret"}}, code: invalid},
		{name: "normalization", cmd: &repb.Command{OutputPaths: []string{"real/../secret"}}, code: invalid},
		{name: "windows separator", cmd: &repb.Command{OutputPaths: []string{`real\secret`}}, code: invalid},
		{name: "empty output", cmd: &repb.Command{OutputPaths: []string{""}}, code: invalid},
		{name: "duplicate output", cmd: &repb.Command{OutputPaths: []string{"real", "real"}}, code: invalid},
		{name: "duplicate legacy output", cmd: &repb.Command{OutputFiles: []string{"real"}, OutputDirectories: []string{"real"}}, code: invalid},
		{name: "legacy file parent", cmd: &repb.Command{OutputFiles: []string{"real", "real/secret"}}, code: invalid},
		{name: "unsupported node property", cmd: &repb.Command{OutputNodeProperties: []string{"mtime"}}, code: invalid},
		{name: "working directory traversal", cmd: &repb.Command{WorkingDirectory: "../", OutputPaths: []string{"secret"}}, code: invalid},
		{name: "working directory symlink", cmd: &repb.Command{WorkingDirectory: "inside-link", OutputPaths: []string{"secret"}}, code: refused},
		{name: "absolute symlink parent", cmd: &repb.Command{OutputPaths: []string{"absolute-link/secret"}}, code: refused},
		{name: "relative symlink parent", cmd: &repb.Command{OutputPaths: []string{"inside-link/secret"}}, code: refused},
		{name: "leaf symlink", cmd: &repb.Command{OutputPaths: []string{"file-link"}}, code: refused},
		{name: "tree symlink", cmd: &repb.Command{OutputPaths: []string{"tree"}}, code: refused},
		{name: "named pipe", cmd: &repb.Command{OutputPaths: []string{"pipe"}}, code: refused},
		{name: "oversized file", cmd: &repb.Command{OutputPaths: []string{"oversized"}}, code: codes.ResourceExhausted},
		{name: "file requested as directory", cmd: &repb.Command{OutputDirectories: []string{"real/secret"}}, code: refused},
		{name: "directory requested as file", cmd: &repb.Command{OutputFiles: []string{"real"}}, code: refused},
	} {
		t.Run(test.name, func(t *testing.T) {
			result, err := s.collect(root, test.cmd)
			if status.Code(err) != test.code || result != nil {
				t.Fatalf("collect returned %v, %v, want nil and %v", result, err, test.code)
			}
		})
	}
	for _, secret := range []string{"outside", "inside"} {
		_, err := s.get(digestOf([]byte(secret)))
		if status.Code(err) != codes.NotFound {
			t.Fatalf("CAS contains bytes reached through an unsafe output path: %v", err)
		}
	}
}
