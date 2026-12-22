package main

import (
	"archive/tar"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestLayerArguments(t *testing.T) {
	args := func(args ...string) []string {
		return append(append([]string{"--memory-mib", "64"}, args...), "--", "true")
	}
	whole := []string{"--layers", "/layers", "--base", "sha256:1", "--project", "/work", "--setup", "ci/setup.sh"}
	spec, err := parseJob(args(append(whole, "--setup-file", "package-lock.json", "--setup-file", "go.mod")...))
	if err != nil || spec.Layer.Script != "ci/setup.sh" || strings.Join(spec.Layer.Files, " ") != "package-lock.json go.mod" {
		t.Fatalf("got %+v, %v", spec.Layer, err)
	}
	for i := 0; i < len(whole); i += 2 {
		partial := append(append([]string{}, whole[:i]...), whole[i+2:]...)
		if _, err := parseJob(args(partial...)); err == nil {
			t.Errorf("accepted a setup without %s", whole[i])
		}
	}
	for _, file := range []string{"/etc/shadow", "../other/file", "a/../b"} {
		if _, err := parseJob(args(append(whole, "--setup-file", file)...)); err == nil {
			t.Errorf("accepted setup file %q", file)
		}
	}
}

func writeProject(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, text := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func TestLayerKeyCoversWhatASetupCanSee(t *testing.T) {
	key := func(base, project string, files ...string) string {
		t.Helper()
		read, err := readSetup(layerSpec{Store: "/s", Base: base, Project: project, Script: "setup", Files: files})
		if err != nil {
			t.Fatal(err)
		}
		return layerKey(base, read)
	}
	project := writeProject(t, map[string]string{"setup": "s", "a": "1", "b": "2", "other": "x"})
	want := key("base", project, "a", "b")
	if key("base", project, "b", "a", "a", "setup") != want {
		t.Error("the order or repetition of files changed the key")
	}
	if err := os.WriteFile(filepath.Join(project, "other"), []byte("y"), 0o644); err != nil || key("base", project, "a", "b") != want {
		t.Error("an undeclared file changed the key")
	}
	seen := map[string]string{want: "the first project"}
	differ := func(what, key string) {
		t.Helper()
		if seen[key] != "" {
			t.Errorf("%s has the key of %s", what, seen[key])
		}
		seen[key] = what
	}
	differ("another base", key("other", project, "a", "b"))
	differ("fewer files", key("base", project, "a"))
	differ("another script", key("base", writeProject(t, map[string]string{"setup": "t", "a": "1", "b": "2"}), "a", "b"))
	differ("bytes moved between files", key("base", writeProject(t, map[string]string{"setup": "s", "a": "12", "b": ""}), "a", "b"))
	if err := os.Chmod(filepath.Join(project, "a"), 0o755); err != nil {
		t.Fatal(err)
	}
	differ("an executable file", key("base", project, "a", "b"))
}

func TestSetupFilesStayInTheProject(t *testing.T) {
	outside := writeProject(t, map[string]string{"secret": "x"})
	project := writeProject(t, map[string]string{"setup": "s"})
	if err := os.Symlink(filepath.Join(outside, "secret"), filepath.Join(project, "link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(project, "dir")); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{"link", "dir", "dir/secret", "missing"} {
		if _, err := readSetup(layerSpec{Project: project, Script: "setup", Files: []string{file}}); err == nil {
			t.Errorf("read %s", file)
		}
	}
}

func TestStoreKeepsRecentLayersWithinItsBudget(t *testing.T) {
	store := layerStore(t.TempDir())
	for _, dir := range []string{"keys", "blobs", "logs", "locks"} {
		if err := os.Mkdir(filepath.Join(string(store), dir), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	name := func(letter string) string { return strings.Repeat(letter, 64) }
	put := func(key, blob string, bytes int64, age time.Duration) {
		data, _ := json.Marshal(layerRecord{Digest: name(blob), Bytes: bytes})
		at := time.Now().Add(-age)
		for path, data := range map[string][]byte{store.path("keys", name(key)): data, store.path("blobs", name(blob)): nil} {
			if err := os.WriteFile(path, data, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Chtimes(path, at, at); err != nil {
				t.Fatal(err)
			}
		}
	}
	put("1", "a", 60, time.Hour)
	put("2", "b", 30, 2*time.Hour)
	put("3", "a", 60, 3*time.Hour) // Shares the first one's archive, so it costs nothing.
	put("4", "c", 30, 4*time.Hour)
	put("5", "d", 30, 5*time.Hour) // The one just made stays whatever its age.
	for blob, age := range map[string]time.Duration{name("e"): 2 * strayAge, name("f"): time.Minute} {
		path, at := store.path("blobs", blob), time.Now().Add(-age)
		if err := os.WriteFile(path, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, at, at); err != nil {
			t.Fatal(err)
		}
	}
	trimStore(store, name("5"), 100)
	left := func(dir string) string {
		var names string
		entries, _ := os.ReadDir(store.path(dir, ""))
		for _, entry := range entries {
			names += entry.Name()[:1]
		}
		return names
	}
	if got := left("keys") + " " + left("blobs"); got != "1235 abdf" {
		t.Errorf("kept %s, want 1235 abdf", got)
	}
}

func TestAnAlteredLayerStaysInItsDirectory(t *testing.T) {
	uid, gid := os.Getuid(), os.Getgid()
	outside := t.TempDir()
	// The unpacked trees are made beside outside, so this file is just outside them.
	if err := os.WriteFile(filepath.Join(filepath.Dir(outside), "neighbour"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	entry := func(kind byte, name, link string) *tar.Header {
		return &tar.Header{Typeflag: kind, Name: name, Linkname: link, Mode: 0o4755, Uid: uid, Gid: gid, Format: tar.FormatPAX}
	}
	for what, headers := range map[string][]*tar.Header{
		"a file below a link":           {entry(tar.TypeSymlink, "out", outside), entry(tar.TypeReg, "out/planted", "")},
		"a file over a link":            {entry(tar.TypeSymlink, "planted", filepath.Join(outside, "planted")), entry(tar.TypeReg, "planted", "")},
		"a directory over a link":       {entry(tar.TypeSymlink, "out", outside), entry(tar.TypeDir, "out", ""), entry(tar.TypeReg, "out/planted", "")},
		"a relative link":               {entry(tar.TypeDir, "a", ""), entry(tar.TypeSymlink, "a/out", "../../"+filepath.Base(outside)), entry(tar.TypeReg, "a/out/planted", "")},
		"a hard link to a file outside": {entry(tar.TypeLink, "planted", "../neighbour")},
		"a hard link below a link":      {entry(tar.TypeReg, "file", ""), entry(tar.TypeSymlink, "out", outside), entry(tar.TypeLink, "out/planted", "file")},
	} {
		var archive bytes.Buffer
		out := tar.NewWriter(&archive)
		for _, header := range append([]*tar.Header{entry(tar.TypeDir, ".", "")}, headers...) {
			if err := out.WriteHeader(header); err != nil {
				t.Fatal(err)
			}
		}
		out.Close()
		tree := filepath.Join(filepath.Dir(outside), "tree")
		if err := os.Mkdir(tree, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := readLayer(&archive, tree); err == nil {
			t.Errorf("%s was unpacked", what)
		}
		if left, _ := os.ReadDir(outside); len(left) != 0 {
			t.Errorf("%s left %s outside", what, left[0].Name())
			os.Remove(filepath.Join(outside, left[0].Name()))
		}
		os.RemoveAll(tree)
	}
}

func TestALayerKeepsItsAttributesModesAndLinks(t *testing.T) {
	from, to := t.TempDir(), t.TempDir()
	os.MkdirAll(filepath.Join(from, "a/b"), 0o751)
	file := filepath.Join(from, "a/b/file")
	for _, err := range []error{os.WriteFile(file, []byte("text"), 0o644), os.Chmod(file, 0o755|os.ModeSetuid), os.Link(file, filepath.Join(from, "link")),
		syscall.Mkfifo(filepath.Join(from, "a/fifo"), 0o640), os.Symlink("b/file", filepath.Join(from, "a/symlink"))} {
		if err != nil {
			t.Fatal(err)
		}
	}
	names := []string{"user.plain", "user.with=sign", "user.%3D"}
	for _, name := range names {
		if err := syscall.Setxattr(file, name, []byte(name), 0); errors.Is(err, syscall.ENOTSUP) {
			names = nil
			break
		} else if err != nil {
			t.Fatal(err)
		}
	}
	var archive bytes.Buffer
	if err := writeLayer(&archive, from); err != nil {
		t.Fatal(err)
	}
	if err := readLayer(&archive, to); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"a", "a/b/file", "a/fifo", "a/symlink"} {
		was, _ := os.Lstat(filepath.Join(from, path))
		is, err := os.Lstat(filepath.Join(to, path))
		if err != nil || is.Mode() != was.Mode() || path != "a/symlink" && !is.ModTime().Equal(was.ModTime()) {
			t.Errorf("%s: got %v, want %v, error %v", path, is, was, err)
		}
	}
	one, _ := os.Stat(filepath.Join(to, "a/b/file"))
	if other, err := os.Stat(filepath.Join(to, "link")); err != nil || !os.SameFile(one, other) {
		t.Error("the hard link is gone")
	}
	for _, name := range names {
		value := make([]byte, 64)
		if n, err := syscall.Getxattr(filepath.Join(to, "a/b/file"), name, value); err != nil || string(value[:n]) != name {
			t.Errorf("attribute %s: %q, %v", name, value[:max(n, 0)], err)
		}
	}
	if names == nil {
		t.Log("this filesystem has no user attributes")
	}
}

func TestAKilledLaunchersCopyGoesAndARunningOnesStays(t *testing.T) {
	local := t.TempDir()
	for _, name := range []string{"killed.new/deep", "killed.gone", "running.new", "done"} {
		if err := os.MkdirAll(filepath.Join(local, name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	held, err := lockFile(filepath.Join(local, "running.lock"), syscall.LOCK_EX, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	makeRoom(local)
	for name, kept := range map[string]bool{"killed.new": false, "killed.gone": false, "running.new": true, "done": true} {
		if _, err := os.Stat(filepath.Join(local, name)); (err == nil) != kept {
			t.Errorf("%s kept %t, want %t", name, err == nil, kept)
		}
	}
}

func TestJobsThatWaitedShareOneFailureAndTheNextTriesAgain(t *testing.T) {
	project := writeProject(t, map[string]string{"setup": "s"})
	spec := layerSpec{Store: t.TempDir(), Base: "b", Project: project, Script: "setup"}
	local := filepath.Join(t.TempDir(), "layers")
	var runs atomic.Int32
	release := make(chan struct{})
	run := func([]setupFile, io.Writer) (string, func(), error) {
		runs.Add(1)
		<-release
		return "", nil, errors.New("no space left on device")
	}
	// Even the note of a failure finds no room in a full store.
	files, err := readSetup(spec)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(spec.Store, "failed", layerKey(spec.Base, files), "in the way"), 0o700); err != nil {
		t.Fatal(err)
	}
	var started, ended sync.WaitGroup
	for range 3 {
		started.Add(1)
		ended.Go(func() {
			started.Done()
			if _, _, err := useLayer(spec, local, run); err == nil {
				t.Error("a job started without its layer")
			}
		})
	}
	started.Wait()
	time.Sleep(time.Second) // The others wait for the first one's lock by now.
	close(release)
	ended.Wait()
	if got := runs.Load(); got != 1 {
		t.Errorf("three jobs ran the setup %d times", got)
	}
	useLayer(spec, local, run)
	if got := runs.Load(); got != 2 {
		t.Errorf("the next job left the setup at %d runs, want 2", got)
	}
}

func TestARenewedLockComesBackUntilItsFileCloses(t *testing.T) {
	path := filepath.Join(t.TempDir(), "lock")
	held, err := lockFile(path, syscall.LOCK_EX, nil)
	if err != nil {
		t.Fatal(err)
	}
	other, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	free := func() bool {
		if syscall.Flock(int(other.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
			return false
		}
		syscall.Flock(int(other.Fd()), syscall.LOCK_UN)
		return true
	}
	renewLock(held, time.Millisecond)
	// The owner of the store dropped the lock.
	syscall.Flock(int(held.Fd()), syscall.LOCK_UN)
	for free() {
		time.Sleep(time.Millisecond)
	}
	held.Close()
	for !free() {
		time.Sleep(time.Millisecond)
	}
}

func TestOnlyWhatASetupChangedInTheEnvironmentReachesAJob(t *testing.T) {
	image := "PATH=/usr/bin:/bin\nLANG=C\n"
	if changed := changedEnvironment(image, image); len(changed) != 0 {
		t.Fatalf("a setup that changed nothing gave %q", changed)
	}
	changed := changedEnvironment(image, "PATH=/opt/tool/bin:/usr/bin:/bin\nLANG=C\nCACHE=\"/opt/cache\"\nMINE=setup\n")
	if want := []string{"CACHE=/opt/cache", "MINE=setup", "PATH=/opt/tool/bin"}; !slices.Equal(changed, want) {
		t.Fatalf("got %q, want %q", changed, want)
	}
	// The image's file does not name where the caller's tools are, and the caller's own values win.
	t.Setenv("PATH", "/usr/local/go/bin:/usr/bin")
	t.Setenv("MINE", "caller")
	t.Setenv("CACHE", "")
	os.Unsetenv("CACHE")
	applyEnvironment(changed)
	for name, want := range map[string]string{"PATH": "/opt/tool/bin:/usr/local/go/bin:/usr/bin", "MINE": "caller", "CACHE": "/opt/cache"} {
		if got := os.Getenv(name); got != want {
			t.Errorf("%s is %q, want %q", name, got, want)
		}
	}
}
