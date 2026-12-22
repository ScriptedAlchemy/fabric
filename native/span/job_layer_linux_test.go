package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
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
