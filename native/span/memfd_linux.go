//go:build linux

package main

import (
	"os"
	"sync"
	"syscall"
	"unsafe"
)

// All credential starts in a member share the same sealed executable for the member's lifetime.
var startShimFile = sync.OnceValues(func() (*os.File, error) {
	const (
		mfdCloexec      = 1
		mfdAllowSealing = 2
		fAddSeals       = 1033
		sealAll         = 15 // F_SEAL_SEAL | F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_WRITE
	)
	name := []byte("fabric-span-start\x00")
	fd, _, errno := syscall.Syscall(syscall.SYS_MEMFD_CREATE, uintptr(unsafe.Pointer(&name[0])), mfdCloexec|mfdAllowSealing, 0)
	if errno != 0 {
		return nil, errno
	}
	file := os.NewFile(fd, "fabric-span-start")
	if _, err := file.Write(shimStartBytes); err != nil {
		file.Close()
		return nil, err
	}
	if _, _, errno := syscall.Syscall(syscall.SYS_FCNTL, fd, fAddSeals, sealAll); errno != 0 {
		file.Close()
		return nil, errno
	}
	return file, nil
})
