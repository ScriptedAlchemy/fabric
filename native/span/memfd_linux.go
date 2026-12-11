//go:build linux

package main

import (
	"syscall"
	"unsafe"
)

func memfdCreate(name string) (int, error) {
	b, err := syscall.BytePtrFromString(name)
	if err != nil {
		return -1, err
	}
	fd, _, errno := syscall.Syscall(syscall.SYS_MEMFD_CREATE, uintptr(unsafe.Pointer(b)), 0, 0)
	if errno != 0 {
		return -1, errno
	}
	return int(fd), nil
}
