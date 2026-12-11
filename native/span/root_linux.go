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
		source := path.Join(shared, dir[0])
		if err := os.MkdirAll(dir[1], 0o755); err != nil {
			return err
		}
		// A home that is a symbolic link is bound and seeded where it points, so the link keeps working.
		if resolved, err := filepath.EvalSymlinks(dir[1]); err == nil {
			dir[1] = resolved
		}
		if err := seedShared(ctx, dir[1], source); err != nil {
			return fmt.Errorf("copy %s to the span's %s: %w", dir[1], dir[0], err)
		}
		if err := syscall.Mount(source, dir[1], "", syscall.MS_BIND, ""); err != nil {
			return fmt.Errorf("bind %s over %s: %w", source, dir[1], err)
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
			if err := os.Mkdir(target, 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
				return err
			}
			// The export's owner must still be able to create the descendants. Restore the image's
			// mode only after the whole tree is copied, children before parents, including on error.
			dirs = append(dirs, directory{target, mode})
			return os.Chmod(target, mode|0o700)
		case entry.Type()&fs.ModeSymlink != 0:
			link, err := os.Readlink(name)
			if err != nil {
				return err
			}
			if err := os.Symlink(link, target); err != nil && !errors.Is(err, fs.ErrExist) {
				return err
			}
		case entry.Type().IsRegular():
			st := info.Sys().(*syscall.Stat_t)
			key := [2]uint64{st.Dev, st.Ino}
			if first, ok := linked[key]; ok {
				if err := os.Link(first, target); err != nil && !errors.Is(err, fs.ErrExist) {
					return err
				}
				return nil
			}
			if st.Nlink > 1 {
				linked[key] = target
			}
			return copyNew(name, target, mode)
		}
		return nil
	})
	for i := len(dirs) - 1; i >= 0; i-- {
		err = errors.Join(err, os.Chmod(dirs[i].path, dirs[i].mode))
	}
	return errors.Join(err, ctx.Err())
}

// copyNew copies a regular file to a name that does not exist yet and gives it mode, whatever the umask.
func copyNew(src, dst string, mode fs.FileMode) error {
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
