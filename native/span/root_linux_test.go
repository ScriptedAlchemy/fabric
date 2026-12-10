package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
)

func TestSeedCopiesWhatTheTargetLacks(t *testing.T) {
	src, dst := t.TempDir(), t.TempDir()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.WriteFile(filepath.Join(src, ".profile"), []byte("image"), 0o640))
	must(os.Mkdir(filepath.Join(src, ".config"), 0o700))
	must(os.WriteFile(filepath.Join(src, ".config", "tool"), []byte("setting"), 0o600))
	must(os.Symlink(".profile", filepath.Join(src, "link")))
	must(os.WriteFile(filepath.Join(dst, ".profile"), []byte("written by another member"), 0o640))
	must(seed(t.Context(), src, dst))
	for name, want := range map[string]string{".profile": "written by another member", ".config/tool": "setting"} {
		got, err := os.ReadFile(filepath.Join(dst, name))
		if err != nil || string(got) != want {
			t.Errorf("%s = %q, %v; want %q", name, got, err, want)
		}
	}
	if info, err := os.Stat(filepath.Join(dst, ".config")); err != nil || info.Mode().Perm() != 0o700 {
		t.Errorf(".config mode %v, %v", info.Mode(), err)
	}
	if link, err := os.Readlink(filepath.Join(dst, "link")); err != nil || link != ".profile" {
		t.Errorf("link = %q, %v", link, err)
	}
}

func TestSeedKeepsHardLinksAndExactModes(t *testing.T) {
	src, dst := t.TempDir(), t.TempDir()
	old := syscall.Umask(0o077)
	defer syscall.Umask(old)
	if err := os.WriteFile(filepath.Join(src, "a"), []byte("one"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Join(src, "a"), 0o664); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(filepath.Join(src, "a"), filepath.Join(src, "b")); err != nil {
		t.Fatal(err)
	}
	if err := seed(t.Context(), src, dst); err != nil {
		t.Fatal(err)
	}
	var a, b syscall.Stat_t
	if err := syscall.Stat(filepath.Join(dst, "a"), &a); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Stat(filepath.Join(dst, "b"), &b); err != nil {
		t.Fatal(err)
	}
	if a.Ino != b.Ino {
		t.Errorf("a and b are inodes %d and %d, not one file", a.Ino, b.Ino)
	}
	if a.Mode&0o7777 != 0o664 {
		t.Errorf("a has mode %o, want 664", a.Mode&0o7777)
	}
}

func TestSeedReadOnlyDirectories(t *testing.T) {
	src, dst := t.TempDir(), t.TempDir()
	for _, root := range []string{src, dst} {
		if err := os.MkdirAll(filepath.Join(root, "nested", "deeper"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for i := range 8 {
		name := filepath.Join(src, "nested", "deeper", fmt.Sprint(i))
		if err := os.WriteFile(name, []byte("image"), 0o640); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Link(filepath.Join(src, "nested", "deeper", "0"), filepath.Join(src, "nested", "linked")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("deeper/0", filepath.Join(src, "nested", "symlink")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dst, "nested", "deeper", "7"), []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Cleanup must be able to remove entries from the read-only directories, even after a failed seed.
	t.Cleanup(func() {
		for _, root := range []string{src, dst} {
			for _, rel := range []string{".", "nested", "nested/deeper"} {
				os.Chmod(filepath.Join(root, rel), 0o700)
			}
		}
	})
	for _, root := range []string{src, dst} {
		for _, rel := range []string{"nested/deeper", "nested", "."} {
			if err := os.Chmod(filepath.Join(root, rel), 0o555); err != nil {
				t.Fatal(err)
			}
		}
	}
	// Each member seeds the same root before the command starts. A member that finishes first must not
	// prevent the others from observing entries it created under a directory it has already sealed.
	start := make(chan struct{})
	results := make(chan error, 3)
	var workers sync.WaitGroup
	for range 3 {
		workers.Add(1)
		go func() {
			defer workers.Done()
			<-start
			results <- seedShared(t.Context(), src, dst)
		}()
	}
	close(start)
	workers.Wait()
	close(results)
	for err := range results {
		if err != nil {
			t.Fatal(err)
		}
	}
	if err := seedShared(t.Context(), src, dst); err != nil {
		t.Fatalf("seeding the completed read-only tree again: %v", err)
	}
	for i := range 8 {
		want := "image"
		if i == 7 {
			want = "keep"
		}
		got, err := os.ReadFile(filepath.Join(dst, "nested", "deeper", fmt.Sprint(i)))
		if err != nil || string(got) != want {
			t.Fatalf("file %d = %q, %v; want %q", i, got, err, want)
		}
	}
	for _, rel := range []string{".", "nested", "nested/deeper"} {
		info, err := os.Stat(filepath.Join(dst, rel))
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0o555 {
			t.Errorf("%s mode = %o, want 555", rel, info.Mode().Perm())
		}
	}
	first, err := os.Stat(filepath.Join(dst, "nested", "deeper", "0"))
	if err != nil {
		t.Fatal(err)
	}
	linked, err := os.Stat(filepath.Join(dst, "nested", "linked"))
	if err != nil || !os.SameFile(first, linked) {
		t.Fatalf("hard link was not kept: %v", err)
	}
	if link, err := os.Readlink(filepath.Join(dst, "nested", "symlink")); err != nil || link != "deeper/0" {
		t.Fatalf("symlink = %q, %v", link, err)
	}
}

func TestSeedSharedCompletionDoesNotTraverseSealedDirectories(t *testing.T) {
	src, dst := t.TempDir(), t.TempDir()
	if err := os.WriteFile(filepath.Join(src, "file"), []byte("copied"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := seedShared(t.Context(), src, dst); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(src, 0o700); os.Chmod(dst, 0o700) })
	for _, dir := range []string{src, dst} {
		if err := os.Chmod(dir, 0); err != nil {
			t.Fatal(err)
		}
	}
	if err := seedShared(t.Context(), src, dst); err != nil {
		t.Fatalf("a completed seed must not traverse the image or shared directory again: %v", err)
	}
	if info, err := os.Stat(dst); err != nil || info.Mode().Perm() != 0 {
		t.Fatalf("the completed directory's mode changed: %v", err)
	}
}

type waitingContext struct {
	context.Context
	waiting chan struct{}
	once    sync.Once
}

func (c *waitingContext) Done() <-chan struct{} {
	c.once.Do(func() { close(c.waiting) })
	return c.Context.Done()
}

func TestSeedSharedWaitCanBeCancelled(t *testing.T) {
	src, dst := t.TempDir(), t.TempDir()
	state := filepath.Join(filepath.Dir(dst), ".seed-"+filepath.Base(dst))
	if err := os.Mkdir(state, 0o700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	observed := &waitingContext{Context: ctx, waiting: make(chan struct{})}
	result := make(chan error, 1)
	go func() { result <- seedShared(observed, src, dst) }()
	<-observed.waiting // Done is consulted only once the missing result has put this member in the wait loop.
	cancel()
	if err := <-result; !errors.Is(err, context.Canceled) {
		t.Fatalf("waiting for another member: %v", err)
	}
}

func TestSeedSharedPublishesCopyFailure(t *testing.T) {
	src, dst := filepath.Join(t.TempDir(), "missing"), t.TempDir()
	first := seedShared(t.Context(), src, dst)
	if !errors.Is(first, os.ErrNotExist) {
		t.Fatalf("copying the missing source: %v", first)
	}
	second := seedShared(t.Context(), src, dst)
	if second == nil || !strings.Contains(second.Error(), first.Error()) {
		t.Fatalf("the waiting member did not receive the copy failure: %v", second)
	}
}
