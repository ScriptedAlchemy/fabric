package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"
)

func TestWriteSeedTreeKeepsModesAndLinks(t *testing.T) {
	source := t.TempDir()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.Mkdir(filepath.Join(source, "nested"), 0o700))
	must(os.WriteFile(filepath.Join(source, "nested", "file"), []byte("content"), 0o600))
	must(os.Chmod(filepath.Join(source, "nested", "file"), 0o664))
	must(os.Chmod(filepath.Join(source, "nested"), 0o555))
	t.Cleanup(func() { _ = os.Chmod(filepath.Join(source, "nested"), 0o700) })
	must(os.Link(filepath.Join(source, "nested", "file"), filepath.Join(source, "other")))
	must(os.Symlink("nested/file", filepath.Join(source, "symlink")))
	must(syscall.Mkfifo(filepath.Join(source, "pipe"), 0o600))
	must(os.Chmod(source, 0o777|os.ModeSticky))
	var archive bytes.Buffer
	must(writeSeedTree(t.Context(), &archive, "tmp", source, func(string, *syscall.Stat_t) {}))
	want := "{\"path\":\"tmp\",\"kind\":\"directory\",\"mode\":1023}\n" +
		"{\"path\":\"tmp/nested\",\"kind\":\"directory\",\"mode\":365}\n" +
		"{\"path\":\"tmp/nested/file\",\"kind\":\"file\",\"mode\":436,\"size\":7}\ncontent" +
		"{\"path\":\"tmp/other\",\"kind\":\"hardlink\",\"mode\":436,\"target\":\"tmp/nested/file\"}\n" +
		"{\"path\":\"tmp/symlink\",\"kind\":\"symlink\",\"mode\":511,\"target\":\"nested/file\"}\n"
	if archive.String() != want {
		t.Fatalf("seed = %q, want %q", archive.String(), want)
	}
}

func TestInitializeSharedSeedsSendsOneArchiveAcrossMembers(t *testing.T) {
	for _, members := range []int{1, 2, 3} {
		shared, source := t.TempDir(), t.TempDir()
		if err := os.WriteFile(filepath.Join(shared, ".seed-pending"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(source, "example"), []byte("seed"), 0o600); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(t.Context())
		var workers sync.WaitGroup
		results := make(chan error, members)
		dirs := [][2]string{{"tmp", source}}
		published := filepath.Join(shared, "trees")
		for range members {
			workers.Go(func() {
				path, err := initializeSharedSeeds(ctx, shared, dirs, os.Getuid(), os.Getgid())
				if err == nil && path != published {
					t.Errorf("member found trees at %q, want %q", path, published)
				}
				results <- err
			})
		}
		func() {
			defer workers.Wait()
			defer cancel()
			for {
				file, err := os.Open(filepath.Join(shared, ".seed"))
				if err == nil {
					defer file.Close()
					archive, err := gzip.NewReader(file)
					if err != nil {
						t.Fatal(err)
					}
					defer archive.Close()
					data, err := io.ReadAll(archive)
					if err != nil || !bytes.HasSuffix(data, []byte("\nseed")) {
						t.Fatalf("delivered archive = %q, %v", data, err)
					}
					if err := os.Mkdir(published, 0o700); err != nil {
						t.Fatal(err)
					}
					break
				}
				if !errors.Is(err, os.ErrNotExist) {
					t.Fatal(err)
				}
				select {
				case err := <-results:
					t.Fatalf("member returned before publication: %v", err)
				case <-time.After(time.Millisecond):
				}
			}
			for range members {
				if err := <-results; err != nil {
					t.Fatal(err)
				}
			}
		}()
		entries, err := os.ReadDir(shared)
		if err != nil || len(entries) != 4 {
			t.Fatalf("expected one claim, one archive, one published directory and one ownership marker for %d members: %v, %v", members, entries, err)
		}
	}
}

func TestInitializeSharedSeedsWaitCanBeCancelled(t *testing.T) {
	shared, source := t.TempDir(), t.TempDir()
	if err := os.Mkdir(filepath.Join(shared, ".seed-claim"), 0o700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	waiting := &waitingContext{Context: ctx, waiting: make(chan struct{})}
	result := make(chan error, 1)
	go func() {
		_, err := initializeSharedSeeds(waiting, shared, [][2]string{{"tmp", source}}, os.Getuid(), os.Getgid())
		result <- err
	}()
	<-waiting.waiting
	cancel()
	if err := <-result; !errors.Is(err, context.Canceled) {
		t.Fatalf("waiting for initializer: %v", err)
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

func TestFailedInitializerDoesNotDeliverAPartialArchive(t *testing.T) {
	shared, source := t.TempDir(), t.TempDir()
	if err := os.WriteFile(filepath.Join(shared, ".seed-pending"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	dirs := [][2]string{{"tmp", source}, {"home", filepath.Join(source, "missing")}}
	if _, err := initializeSharedSeeds(t.Context(), shared, dirs, os.Getuid(), os.Getgid()); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing source returned %v", err)
	}
	entries, err := os.ReadDir(shared)
	if err != nil || len(entries) != 1 || entries[0].Name() != ".seed-claim" {
		t.Fatalf("failed initializer left more than the claim: %v, %v", entries, err)
	}
}

func TestSharedSeedsKeepOwnersOtherThanTheCommandUser(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("needs root to change owners")
	}
	shared, source := t.TempDir(), t.TempDir()
	for name, uid := range map[string]int{"mine": 1000, "roots": 0, "link": 7} {
		at := filepath.Join(source, name)
		var err error
		if name == "link" {
			err = os.Symlink("mine", at)
		} else {
			err = os.WriteFile(at, nil, 0o600)
		}
		if err = errors.Join(err, os.Lchown(at, uid, uid)); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(shared, ".seed-pending"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	others, err := deliverSharedSeeds(t.Context(), shared, [][2]string{{"home", source}}, 1000, 1000)
	if err != nil {
		t.Fatal(err)
	}
	// The host unpacks the archive as the command user's files.
	published := filepath.Join(shared, "trees")
	if err := errors.Join(os.Mkdir(published, 0o700), os.CopyFS(filepath.Join(published, "home"), os.DirFS(source))); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"", "mine", "roots", "link"} {
		if err := os.Lchown(filepath.Join(published, "home", name), 1000, 1000); err != nil {
			t.Fatal(err)
		}
	}
	if err := chownSeeds(t.Context(), published, others); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]uint32{"": 0, "mine": 1000, "roots": 0, "link": 7} {
		info, err := os.Lstat(filepath.Join(published, "home", name))
		if err != nil {
			t.Fatal(err)
		}
		if stat := info.Sys().(*syscall.Stat_t); stat.Uid != want || stat.Gid != want {
			t.Errorf("%q is owned by %d:%d, want %d", name, stat.Uid, stat.Gid, want)
		}
	}
}
