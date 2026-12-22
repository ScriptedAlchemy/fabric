package main

import (
	"os"
	"syscall"
	"time"
	"unsafe"
)

const trimInterval = time.Minute

// returnBlocks hands the blocks of deleted files back to the host. The kernel skips block groups in which
// nothing was freed since the last turn. The work disk's mount point is out of reach once the job's root is
// entered, so this keeps its directory open.
func returnBlocks(work *os.File) {
	const fitrim = 0xc0185879 // FITRIM
	for range time.Tick(trimInterval) {
		area := struct{ start, length, least uint64 }{0, ^uint64(0), 1 << 20}
		if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, work.Fd(), fitrim, uintptr(unsafe.Pointer(&area))); errno != 0 {
			logf("trim the work disk: %v", errno)
			return
		}
	}
}
