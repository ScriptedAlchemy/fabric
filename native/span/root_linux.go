package main

import (
	"fmt"
	"os"
	"path"
	"syscall"
)

// sharedDirs are the directories of a span's shared storage that a member binds over its own.
var sharedDirs = [][2]string{{"tmp", "/tmp"}, {"var-tmp", "/var/tmp"}}

// sealedDirs become read-only where they are mounts of their own. /dev keeps its device nodes usable, and
// /dev/shm is refused because a shared mapping cannot reach another member's kernel.
var sealedDirs = []string{"/", "/run", "/dev", "/dev/shm"}

// sealRoot gives a member the file tree a span promises. /tmp and /var/tmp become directories of the span's shared
// storage, and every other writable mount becomes read-only, so a write the other members could not see fails with
// EROFS instead of diverging. The stub's mount point and /var/tmp are made first, while the root can still take them.
func sealRoot(shared string) error {
	if shared != "" {
		for _, dir := range sharedDirs {
			if err := os.MkdirAll(dir[1], 0o1777); err != nil {
				return err
			}
			if err := syscall.Mount(path.Join(shared, dir[0]), dir[1], "", syscall.MS_BIND, ""); err != nil {
				return fmt.Errorf("bind %s over %s: %w", path.Join(shared, dir[0]), dir[1], err)
			}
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

// mountPoint reports whether dir exists on another file system than its parent.
func mountPoint(dir string) bool {
	var st, parent syscall.Stat_t
	return syscall.Stat(dir, &st) == nil && syscall.Stat(path.Dir(dir), &parent) == nil && st.Dev != parent.Dev
}
