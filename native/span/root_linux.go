package main

import (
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
func sealRoot(shared, home string) error {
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
		if err := seed(dir[1], source); err != nil {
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

// seed copies what src holds into dst, leaving anything dst already has. Modes are kept exactly and hard links stay
// links. Owners are the export's. Every member seeds from the same root before its hello, so it does not matter which
// member copies a file, and the root command starts after all of them.
func seed(src, dst string) error {
	linked := map[[2]uint64]string{}
	return filepath.WalkDir(src, func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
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
			return os.Chmod(target, mode)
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
