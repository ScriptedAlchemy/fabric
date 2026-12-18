package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"

	repb "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"google.golang.org/genproto/googleapis/rpc/errdetails"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/wrapperspb"
)

func newInputServer(t *testing.T) *server {
	t.Helper()
	return &server{root: t.TempDir()}
}

func putBlob(t *testing.T, s *server, data []byte) *repb.Digest {
	t.Helper()
	d, err := s.put(data)
	if err != nil {
		t.Fatalf("put: %v", err)
	}
	return d
}

// emptyDir is a fresh empty directory beside nothing else, so a test can see
// whether anything was written outside it.
func emptyDir(t *testing.T) (parent, root string) {
	t.Helper()
	parent = t.TempDir()
	root = filepath.Join(parent, "root")
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	return parent, root
}

func listTree(t *testing.T, root string) map[string]string {
	t.Helper()
	got := map[string]string{}
	err := filepath.WalkDir(root, func(p string, e fs.DirEntry, err error) error {
		if err != nil || p == root {
			return err
		}
		info, err := e.Info()
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, p)
		entry := info.Mode().String()
		if info.Mode().IsRegular() {
			data, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			entry += " " + string(data)
		}
		got[filepath.ToSlash(rel)] = entry
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func TestMaterializeWritesTree(t *testing.T) {
	s := newInputServer(t)
	tool := putBlob(t, s, []byte("#!/bin/sh\n"))
	source := putBlob(t, s, []byte("int main;\n"))
	empty := digestOf(nil)
	shared := putDir(t, s, &repb.Directory{Files: []*repb.FileNode{{Name: "lib.c", Digest: source}}})
	top := putDir(t, s, &repb.Directory{
		Files: []*repb.FileNode{
			{Name: "empty", Digest: empty},
			{Name: "run.sh", Digest: tool, IsExecutable: true},
		},
		Directories: []*repb.DirectoryNode{
			{Name: "a", Digest: shared},
			{Name: "b", Digest: shared},
			{Name: "out", Digest: empty},
		},
	})
	_, root := emptyDir(t)
	if err := s.materialize(root, top); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	want := map[string]string{
		"empty":   "-r--r--r-- ",
		"run.sh":  "-r-xr-xr-x #!/bin/sh\n",
		"a":       "drwxr-xr-x",
		"a/lib.c": "-r--r--r-- int main;\n",
		"b":       "drwxr-xr-x",
		"b/lib.c": "-r--r--r-- int main;\n",
		"out":     "drwxr-xr-x",
	}
	got := listTree(t, root)
	if len(got) != len(want) {
		t.Fatalf("tree = %v, want %v", got, want)
	}
	for name, entry := range want {
		if got[name] != entry {
			t.Errorf("%s = %q, want %q", name, got[name], entry)
		}
	}
}

func TestMaterializeRefusesUnsafeDirectories(t *testing.T) {
	s := newInputServer(t)
	file := putBlob(t, s, []byte("x"))
	sub := putDir(t, s, &repb.Directory{})
	cases := map[string]*repb.Directory{
		"parent name":      {Files: []*repb.FileNode{{Name: "..", Digest: file}}},
		"dot name":         {Directories: []*repb.DirectoryNode{{Name: ".", Digest: sub}}},
		"empty name":       {Files: []*repb.FileNode{{Name: "", Digest: file}}},
		"nested name":      {Files: []*repb.FileNode{{Name: "../escape", Digest: file}}},
		"absolute name":    {Files: []*repb.FileNode{{Name: "/etc", Digest: file}}},
		"nul name":         {Files: []*repb.FileNode{{Name: "a\x00b", Digest: file}}},
		"duplicate name":   {Files: []*repb.FileNode{{Name: "a", Digest: file}}, Directories: []*repb.DirectoryNode{{Name: "a", Digest: sub}}},
		"symlink":          {Symlinks: []*repb.SymlinkNode{{Name: "link", Target: "../../etc/passwd"}}},
		"relative symlink": {Symlinks: []*repb.SymlinkNode{{Name: "link", Target: "file"}}},
		"file mode":        {Files: []*repb.FileNode{{Name: "a", Digest: file, NodeProperties: &repb.NodeProperties{UnixMode: wrapperspb.UInt32(0o4755)}}}},
		"missing digest":   {Files: []*repb.FileNode{{Name: "a"}}},
		"bad digest":       {Files: []*repb.FileNode{{Name: "a", Digest: &repb.Digest{Hash: "../../x", SizeBytes: 1}}}},
	}
	for name, dir := range cases {
		t.Run(name, func(t *testing.T) {
			parent, root := emptyDir(t)
			err := s.materialize(root, putDir(t, s, dir))
			if status.Code(err) != codes.InvalidArgument {
				t.Fatalf("materialize = %v, want InvalidArgument", err)
			}
			if got := listTree(t, parent); len(got) != 1 {
				t.Fatalf("wrote %v", got)
			}
		})
	}
}

func TestMaterializeRefusesMalformedDirectory(t *testing.T) {
	s := newInputServer(t)
	bad := putBlob(t, s, []byte{0xff, 0xff, 0xff})
	_, root := emptyDir(t)
	if err := s.materialize(root, bad); status.Code(err) != codes.InvalidArgument {
		t.Fatalf("materialize = %v, want InvalidArgument", err)
	}
}

func TestMaterializeReportsMissingBlob(t *testing.T) {
	s := newInputServer(t)
	sum := sha256.Sum256([]byte("never uploaded"))
	missing := &repb.Digest{Hash: hex.EncodeToString(sum[:]), SizeBytes: 14}
	top := putDir(t, s, &repb.Directory{Files: []*repb.FileNode{{Name: "a", Digest: missing}}})
	_, root := emptyDir(t)
	err := s.materialize(root, top)
	st := status.Convert(err)
	if st.Code() != codes.FailedPrecondition {
		t.Fatalf("materialize = %v, want FailedPrecondition", err)
	}
	want := "blobs/" + missing.Hash + "/14"
	for _, detail := range st.Details() {
		if f, ok := detail.(*errdetails.PreconditionFailure); ok && len(f.Violations) == 1 &&
			f.Violations[0].Type == "MISSING" && f.Violations[0].Subject == want {
			return
		}
	}
	t.Fatalf("details = %v, want one MISSING violation for %s", st.Details(), want)
}

func TestMaterializeRefusesDeepTree(t *testing.T) {
	s := newInputServer(t)
	d := putDir(t, s, &repb.Directory{})
	for range maxInputDepth + 1 {
		d = putDir(t, s, &repb.Directory{Directories: []*repb.DirectoryNode{{Name: "d", Digest: d}}})
	}
	parent, root := emptyDir(t)
	err := s.materialize(root, d)
	if status.Code(err) != codes.InvalidArgument || !strings.Contains(err.Error(), "deeper") {
		t.Fatalf("materialize = %v, want InvalidArgument for depth", err)
	}
	if got := listTree(t, parent); len(got) != 1 {
		t.Fatalf("wrote %v", got)
	}
}

// A few distinct directories can name each other often enough to expand to
// millions of entries. The tree is refused before anything is written.
func TestMaterializeRefusesExpandingTree(t *testing.T) {
	s := newInputServer(t)
	d := putDir(t, s, &repb.Directory{})
	for range 21 {
		d = putDir(t, s, &repb.Directory{Directories: []*repb.DirectoryNode{
			{Name: "a", Digest: d},
			{Name: "b", Digest: d},
		}})
	}
	parent, root := emptyDir(t)
	if err := s.materialize(root, d); status.Code(err) != codes.ResourceExhausted {
		t.Fatalf("materialize = %v, want ResourceExhausted", err)
	}
	if got := listTree(t, parent); len(got) != 1 {
		t.Fatalf("wrote %v", got)
	}
}

// Oversized inputs are refused from their digests, before the server looks
// for their bytes, so the client is not asked to upload them.
func TestMaterializeRefusesOversizedInput(t *testing.T) {
	s := newInputServer(t)
	sum := sha256.Sum256([]byte("large"))
	large := &repb.Digest{Hash: hex.EncodeToString(sum[:]), SizeBytes: maxByteStreamBlob}
	dir := &repb.Directory{}
	for i := range maxInputBytes/maxByteStreamBlob + 1 {
		dir.Files = append(dir.Files, &repb.FileNode{Name: fmt.Sprint(i), Digest: large})
	}
	_, root := emptyDir(t)
	if err := s.materialize(root, putDir(t, s, dir)); status.Code(err) != codes.ResourceExhausted {
		t.Fatalf("materialize = %v, want ResourceExhausted", err)
	}
}

func TestMaterializeRequiresEmptyRoot(t *testing.T) {
	s := newInputServer(t)
	top := putDir(t, s, &repb.Directory{})
	_, root := emptyDir(t)
	if err := os.WriteFile(filepath.Join(root, "stale"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := s.materialize(root, top); err == nil {
		t.Fatal("materialize into a non-empty root succeeded")
	}
}
