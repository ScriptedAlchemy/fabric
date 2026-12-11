package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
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

func TestInitializeSharedDirSeedOnceAcrossMembers(t *testing.T) {
	shared := t.TempDir()
	target := t.TempDir()
	for _, rel := range []string{"nested/deep"} {
		if err := os.MkdirAll(filepath.Join(target, rel), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for i := range 12 {
		name := filepath.Join(target, "nested", "deep", fmt.Sprintf("file-%02d", i))
		if err := os.WriteFile(name, []byte(fmt.Sprintf("content-%d", i)), 0o640); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Link(filepath.Join(target, "nested", "deep", "file-00"), filepath.Join(target, "hard")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("nested/deep/file-01", filepath.Join(target, "link")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(target, "existing"), []byte("already here"), 0o600); err != nil {
		t.Fatal(err)
	}

	dirs := [][2]string{{"tmp", target}}
	firstPaths, err := initializeSharedSeeds(t.Context(), shared, dirs)
	if err != nil {
		t.Fatal(err)
	}
	first := firstPaths["tmp"]
	for range 2 {
		nextPaths, err := initializeSharedSeeds(t.Context(), shared, dirs)
		if err != nil {
			t.Fatal(err)
		}
		if nextPaths["tmp"] != first {
			t.Fatalf("published path changed: %q then %q", first, nextPaths["tmp"])
		}
	}

	for _, rel := range []string{"nested/deep/file-00", "nested/deep/file-11", "hard", "link", "existing"} {
		if _, err := os.Lstat(filepath.Join(first, rel)); err != nil {
			t.Fatalf("published %s: %v", rel, err)
		}
	}
	firstInfo, err := os.Stat(filepath.Join(first, "nested/deep/file-00"))
	if err != nil {
		t.Fatal(err)
	}
	hardInfo, err := os.Stat(filepath.Join(first, "hard"))
	if err != nil {
		t.Fatal(err)
	}
	if firstInfo.Sys().(*syscall.Stat_t).Ino != hardInfo.Sys().(*syscall.Stat_t).Ino {
		t.Fatal("hard link was not preserved by the session seed")
	}
}

func TestInitializeSharedDirMetadataDoesNotGrowWithMembers(t *testing.T) {
	expected := int64(0)
	for _, members := range []int{1, 2, 3} {
		t.Run(fmt.Sprintf("%d-members", members), func(t *testing.T) {
			shared := t.TempDir()
			target := t.TempDir()
			if err := os.MkdirAll(filepath.Join(target, "d1", "d2"), 0o755); err != nil {
				t.Fatal(err)
			}
			for i := range 20 {
				content := []byte(fmt.Sprintf("seed-file-%02d-%s", i, strings.Repeat("abcdef", i+1)))
				if err := os.WriteFile(filepath.Join(target, "d1", "d2", fmt.Sprintf("f-%02d", i)), content, 0o640); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.Link(filepath.Join(target, "d1", "d2", "f-00"), filepath.Join(target, "link-file")); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink("d1/d2/f-01", filepath.Join(target, "symlink")); err != nil {
				t.Fatal(err)
			}

			metrics := make([]*seedMetadata, members)
			results := make(chan map[string]string, members)
			errs := make(chan error, members)
			start := make(chan struct{})
			var wg sync.WaitGroup
			dirs := [][2]string{{"tmp", target}}
			for i := range members {
				metrics[i] = &seedMetadata{}
				wg.Add(1)
				go func(i int) {
					defer wg.Done()
					<-start
					published, err := initializeSharedSeedsWithMetadata(t.Context(), shared, dirs, metrics[i])
					if err != nil {
						errs <- err
						return
					}
					results <- published
				}(i)
			}
			close(start)
			wg.Wait()
			close(results)
			close(errs)
			for err := range errs {
				t.Fatal(err)
			}
			var total int64
			initializers := 0
			for _, metric := range metrics {
				total += metric.operations
				if metric.operations != 0 {
					initializers++
				}
			}
			if initializers != 1 {
				t.Fatalf("initializers = %d, want one", initializers)
			}
			if total == 0 {
				t.Fatal("the initializer recorded no destination metadata operations")
			}
			if expected == 0 {
				expected = total
			} else if total != expected {
				t.Fatalf("metadata operations = %d for %d members, want the one-member count %d", total, members, expected)
			}
			t.Logf("members=%d seed-metadata-operations=%d", members, total)
			got, err := os.ReadFile(filepath.Join(shared, "tmp", "d1", "d2", "f-19"))
			if err != nil {
				t.Fatal(err)
			}
			want := []byte(fmt.Sprintf("seed-file-19-%s", strings.Repeat("abcdef", 20)))
			if string(got) != string(want) {
				t.Fatalf("published bytes = %d, want %d", len(got), len(want))
			}
		})
	}
}

func TestInitializeSharedDirWaitCanBeCancelled(t *testing.T) {
	shared := t.TempDir()
	target := t.TempDir()
	state := filepath.Join(shared, ".init-session")
	if err := os.MkdirAll(state, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(state, "claim"), 0o700); err != nil {
		t.Fatal(err)
	}
	dirs := [][2]string{{"tmp", target}}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	result := make(chan error, 1)
	go func() {
		_, err := initializeSharedSeeds(ctx, shared, dirs)
		result <- err
	}()
	// The claim is already present, so the caller enters the wait loop immediately. Cancel after scheduling it and
	// assert the wait is interruptible without an elapsed-time bound.
	go func() {
		time.Sleep(time.Millisecond)
		cancel()
	}()
	if err := <-result; !errors.Is(err, context.Canceled) {
		t.Fatalf("waiting for initializer: %v", err)
	}
}

func TestInitializeSharedDirFailureIsTerminalAndPartial(t *testing.T) {
	shared := t.TempDir()
	target := t.TempDir()
	if err := os.Mkdir(filepath.Join(target, "empty"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Join(target, "empty"), 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(filepath.Join(target, "empty"), 0o700) })

	dirs := [][2]string{{"tmp", target}}
	_, err := initializeSharedSeeds(t.Context(), shared, dirs)
	if err == nil {
		t.Fatal("expected initialization failure")
	}
	_, err = initializeSharedSeeds(t.Context(), shared, dirs)
	if err == nil || !strings.Contains(err.Error(), "initializer failed") {
		t.Fatalf("second member did not receive terminal failure: %v", err)
	}
	if _, err := os.Stat(filepath.Join(shared, "tmp")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("a failed initializer published a seed: %v", err)
	}
	if entries, err := os.ReadDir(filepath.Join(shared, ".init-session")); err != nil {
		t.Fatal(err)
	} else {
		for _, entry := range entries {
			if entry.IsDir() && entry.Name() == "staging" {
				t.Fatal("failed staging directory was not removed")
			}
		}
	}
}
