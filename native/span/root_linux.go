package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
)

// sealedDirs become read-only where they are mounts of their own. /dev keeps its device nodes usable. /dev/shm,
// its own mount, stays a private tmpfs, because a shared mapping cannot reach another member's kernel.
var sealedDirs = []string{"/", "/run", "/dev"}

// sharedDirs are where programs write by convention: each is a directory of the span's shared storage, named by its
// first element, bound over the path in its second. home is the root command user's home directory.
func sharedDirs(home string) [][2]string {
	dirs := [][2]string{{"tmp", "/tmp"}, {"var-tmp", "/var/tmp"}}
	if home != "" && home != "/" {
		dirs = append(dirs, [2]string{"home", home})
	}
	return dirs
}

// seedMetadata counts destination metadata operations the exporter would receive while publishing a seed.
type seedMetadata struct {
	operations int64
}

func (m *seedMetadata) count() {
	if m != nil {
		m.operations++
	}
}

// sealRoot gives a member the file tree a span promises. The places programs write by convention become directories
// of the span's shared storage, each starting with what the root holds there, and every other writable mount becomes
// read-only, so a write the other members could not see fails with EROFS instead of diverging. The stub's mount point
// and any missing shared directory are made first, while the root can still take them.
func sealRoot(ctx context.Context, shared, home string) error {
	dirs := sharedDirs(home)
	for _, dir := range dirs {
		if under := exportUnder(dir[1]); under != "" {
			return fmt.Errorf("the export mounted at %s would be hidden by the span's shared %s; mount it elsewhere", under, dir[1])
		}
	}
	for _, dir := range dirs {
		if err := os.MkdirAll(dir[1], 0o755); err != nil {
			return err
		}
	}
	published, err := initializeSharedSeeds(ctx, shared, dirs)
	if err != nil {
		return fmt.Errorf("initialize shared directories: %w", err)
	}
	for _, dir := range dirs {
		target := dir[1]
		// A home that is a symbolic link is bound and seeded where it points, so the link keeps working.
		if resolved, err := filepath.EvalSymlinks(target); err == nil {
			target = resolved
		}
		if err := syscall.Mount(published[dir[0]], target, "", syscall.MS_BIND, ""); err != nil {
			return fmt.Errorf("bind %s over %s: %w", published[dir[0]], target, err)
		}
	}
	if err := createStubMountPoint(); err != nil {
		return fmt.Errorf("create %s: %w", stubPath, err)
	}
	for _, dir := range sealedDirs {
		if dir != "/" && !mountPoint(dir) {
			continue
		}
		if err := syscall.Mount("", dir, "", syscall.MS_REMOUNT|syscall.MS_BIND|syscall.MS_RDONLY, ""); err != nil {
			return fmt.Errorf("make %s read-only: %w", dir, err)
		}
	}
	return nil
}

// initializeSharedSeeds chooses one initializer for all of a span's shared directories. The shared parent is fresh
// for every session and visible to every member. The winner publishes each complete tree under its shared name and
// only then writes the session ready marker. Losers wait for that marker and bind the finished directories.
func initializeSharedSeeds(ctx context.Context, shared string, dirs [][2]string) (map[string]string, error) {
	return initializeSharedSeedsWithMetadata(ctx, shared, dirs, nil)
}

func initializeSharedSeedsWithMetadata(ctx context.Context, shared string, dirs [][2]string, metadata *seedMetadata) (map[string]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	state := filepath.Join(shared, ".init-session")
	claim := filepath.Join(state, "claim")
	ready := filepath.Join(state, "ready")
	failed := filepath.Join(state, "error")
	if err := os.MkdirAll(state, 0o700); err != nil {
		return nil, err
	}
	if message, err := os.ReadFile(failed); err == nil {
		return nil, fmt.Errorf("initializer failed: %s", strings.TrimSpace(string(message)))
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	if paths, err := publishedSharedSeeds(shared, dirs); err == nil {
		if _, err := os.Stat(ready); err == nil {
			return paths, nil
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	if err := os.Mkdir(claim, 0o700); err == nil {
		paths := map[string]string{}
		staging := map[string]string{}
		for _, dir := range dirs {
			name, target := dir[0], dir[1]
			if err := os.MkdirAll(target, 0o755); err != nil {
				return nil, failSharedSeeds(state, failed, shared, dirs, staging, err)
			}
			resolvedTarget := target
			if resolved, err := filepath.EvalSymlinks(target); err == nil {
				resolvedTarget = resolved
			}
			stage := filepath.Join(state, name+".staging")
			if err := os.RemoveAll(stage); err != nil {
				return nil, failSharedSeeds(state, failed, shared, dirs, staging, err)
			}
			if err := os.MkdirAll(stage, 0o700); err != nil {
				return nil, failSharedSeeds(state, failed, shared, dirs, staging, err)
			}
			staging[name] = stage
			if err := seedWithMetadata(ctx, resolvedTarget, stage, metadata); err != nil {
				return nil, failSharedSeeds(state, failed, shared, dirs, staging, err)
			}
			if err := ctx.Err(); err != nil {
				return nil, failSharedSeeds(state, failed, shared, dirs, staging, err)
			}
			published := filepath.Join(shared, name)
			if err := os.Rename(stage, published); err != nil {
				return nil, failSharedSeeds(state, failed, shared, dirs, staging, err)
			}
			paths[name] = published
		}
		pending := filepath.Join(state, "ready-pending")
		if err := os.WriteFile(pending, []byte("ready\n"), 0o600); err != nil {
			return nil, failSharedSeeds(state, failed, shared, dirs, staging, err)
		}
		if err := os.Rename(pending, ready); err != nil {
			return nil, failSharedSeeds(state, failed, shared, dirs, staging, err)
		}
		_ = os.Remove(claim)
		return paths, nil
	} else if !errors.Is(err, fs.ErrExist) {
		return nil, err
	}
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	for {
		if message, err := os.ReadFile(failed); err == nil {
			return nil, fmt.Errorf("initializer failed: %s", strings.TrimSpace(string(message)))
		} else if !errors.Is(err, fs.ErrNotExist) {
			return nil, err
		}
		if _, err := os.Stat(ready); err == nil {
			return publishedSharedSeeds(shared, dirs)
		} else if !errors.Is(err, fs.ErrNotExist) {
			return nil, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-tick.C:
		}
	}
}

func publishedSharedSeeds(shared string, dirs [][2]string) (map[string]string, error) {
	paths := map[string]string{}
	for _, dir := range dirs {
		path := filepath.Join(shared, dir[0])
		info, err := os.Stat(path)
		if err != nil {
			return nil, err
		}
		if !info.IsDir() {
			return nil, fmt.Errorf("published seed %s is not a directory", path)
		}
		paths[dir[0]] = path
	}
	return paths, nil
}

func failSharedSeeds(state, failed, shared string, dirs [][2]string, staging map[string]string, cause error) error {
	for _, stage := range staging {
		_ = os.RemoveAll(stage)
	}
	for _, dir := range dirs {
		_ = os.RemoveAll(filepath.Join(shared, dir[0]))
	}
	pending := filepath.Join(state, "failed")
	_ = os.WriteFile(pending, []byte(cause.Error()), 0o600)
	_ = os.Rename(pending, failed)
	_ = os.Remove(filepath.Join(state, "claim"))
	return cause
}

// seedShared gives one member the copy, and the others its result. The span owns a fresh shared parent for its
// whole lifetime, so no stale claim is reused by another span. Keeping the result outside dst lets waiters finish
// even when an image directory's final mode has no search permission. A member that exits before publishing its
// result fails the span; startup cancellation releases the other members rather than stealing an active claim.
func seedShared(ctx context.Context, src, dst string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	state := filepath.Join(filepath.Dir(dst), ".seed-"+filepath.Base(dst))
	result := filepath.Join(state, "result")
	if err := os.Mkdir(state, 0o700); err == nil {
		copied := seed(ctx, src, dst)
		var message []byte
		if copied != nil {
			message = []byte(copied.Error())
		}
		pending := filepath.Join(state, "pending")
		if err := os.WriteFile(pending, message, 0o600); err != nil {
			return errors.Join(copied, err)
		}
		return errors.Join(copied, os.Rename(pending, result))
	} else if !errors.Is(err, fs.ErrExist) {
		return err
	}
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	for {
		message, err := os.ReadFile(result)
		if err == nil {
			if len(message) != 0 {
				return fmt.Errorf("another member could not seed the shared directory: %s", message)
			}
			return nil
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-tick.C:
		}
	}
}

// seed copies what src holds into dst, leaving anything dst already has. Modes are kept exactly and hard links stay
// links. Owners are the export's. Only the member that claimed this shared directory writes it before hello.
func seed(ctx context.Context, src, dst string) error {
	return seedWithMetadata(ctx, src, dst, nil)
}

func seedWithMetadata(ctx context.Context, src, dst string, metadata *seedMetadata) error {
	linked := map[[2]uint64]string{}
	type directory struct {
		path string
		mode fs.FileMode
	}
	var dirs []directory
	err := filepath.WalkDir(src, func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		rel, _ := filepath.Rel(src, name)
		target := filepath.Join(dst, rel)
		info, err := entry.Info()
		if err != nil {
			return err
		}
		mode := info.Mode() & (fs.ModePerm | fs.ModeSetuid | fs.ModeSetgid | fs.ModeSticky)
		switch {
		case entry.IsDir():
			if rel != "." && mountPoint(name) {
				return fs.SkipDir
			}
			metadata.count()
			if err := os.Mkdir(target, 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
				return err
			}
			// The export's owner must still be able to create the descendants. Restore the image's
			// mode only after the whole tree is copied, children before parents, including on error.
			dirs = append(dirs, directory{target, mode})
			metadata.count()
			return os.Chmod(target, mode|0o700)
		case entry.Type()&fs.ModeSymlink != 0:
			link, err := os.Readlink(name)
			if err != nil {
				return err
			}
			metadata.count()
			if err := os.Symlink(link, target); err != nil && !errors.Is(err, fs.ErrExist) {
				return err
			}
		case entry.Type().IsRegular():
			st := info.Sys().(*syscall.Stat_t)
			key := [2]uint64{st.Dev, st.Ino}
			if first, ok := linked[key]; ok {
				metadata.count()
				if err := os.Link(first, target); err != nil && !errors.Is(err, fs.ErrExist) {
					return err
				}
				return nil
			}
			if st.Nlink > 1 {
				linked[key] = target
			}
			return copyNewWithMetadata(name, target, mode, metadata)
		}
		return nil
	})
	for i := len(dirs) - 1; i >= 0; i-- {
		metadata.count()
		err = errors.Join(err, os.Chmod(dirs[i].path, dirs[i].mode))
	}
	return errors.Join(err, ctx.Err())
}

// copyNew copies a regular file to a name that does not exist yet and gives it mode, whatever the umask.
func copyNew(src, dst string, mode fs.FileMode) error {
	return copyNewWithMetadata(src, dst, mode, nil)
}

func copyNewWithMetadata(src, dst string, mode fs.FileMode, metadata *seedMetadata) error {
	metadata.count()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if errors.Is(err, fs.ErrExist) {
		return nil
	}
	if err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		out.Close()
		return err
	}
	defer in.Close()
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	metadata.count()
	return os.Chmod(dst, mode)
}

// exportUnder names a 9p mount at or under dir, or is empty.
func exportUnder(dir string) string {
	info, _ := os.ReadFile("/proc/self/mountinfo")
	for _, line := range strings.Split(string(info), "\n") {
		fields := strings.Fields(line)
		dash := slices.Index(fields, "-")
		if dash < 0 || len(fields) <= dash+1 || len(fields) < 5 || fields[dash+1] != "9p" {
			continue
		}
		if at := fields[4]; at == dir || strings.HasPrefix(at, dir+"/") {
			return at
		}
	}
	return ""
}

// mountPoint reports whether dir exists on another file system than its parent.
func mountPoint(dir string) bool {
	var st, parent syscall.Stat_t
	return syscall.Stat(dir, &st) == nil && syscall.Stat(path.Dir(dir), &parent) == nil && st.Dev != parent.Dev
}
