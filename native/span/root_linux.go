package main

import (
	"fmt"
	"syscall"
)

// sealRoot gives a member the file tree a span promises. /tmp becomes the span's shared directory, and the
// root and /run become read-only, so a write the other members could not see fails with EROFS instead of
// diverging. The stub's mount point is made first, while the root can still take it.
func sealRoot(tmp string) error {
	if tmp != "" {
		if err := syscall.Mount(tmp, "/tmp", "", syscall.MS_BIND, ""); err != nil {
			return fmt.Errorf("bind %s over /tmp: %w", tmp, err)
		}
	}
	if err := createStubMountPoint(); err != nil {
		return fmt.Errorf("create %s: %w", stubPath, err)
	}
	var root, run syscall.Stat_t
	if err := syscall.Stat("/", &root); err != nil {
		return err
	}
	if err := syscall.Stat("/run", &run); err != nil {
		return err
	}
	dirs := []string{"/"}
	if run.Dev != root.Dev {
		dirs = append(dirs, "/run")
	}
	for _, dir := range dirs {
		if err := syscall.Mount("", dir, "", syscall.MS_REMOUNT|syscall.MS_BIND|syscall.MS_RDONLY, ""); err != nil {
			return fmt.Errorf("make %s read-only: %w", dir, err)
		}
	}
	return nil
}
