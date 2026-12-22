package main

import (
	"fmt"
	"syscall"
	"unsafe"
)

// The ioctls that set a file's flags and its project: FS_IOC_FSSETXATTR, FS_IOC_SETFLAGS and FS_IOC32_SETFLAGS. The
// kernel reads the command as 32 bits.
var setAttributeIoctls = []uint32{0x401c5820, 0x40086602, 0x40046602}

// fileSetattr is file_setattr(2), which every ABI numbers alike.
const fileSetattr = 469

// entry is one way into the kernel and the numbers ioctl has there.
type entry struct {
	arch   uint32
	ioctls []uint32
	other  []uint32
}

// attributeFilter refuses every call that sets a file's flags or project, and allows everything else. A job could
// otherwise take its files out of its disk limit: an overlay repeats the change on its own copy with the rights of
// whoever mounted it, which the job does not have.
func attributeFilter() []sockFilter {
	const ldAbs, jeq, ret, retErrno = 0x20, 0x15, 0x06, 0x00050000
	deny := sockFilter{ret, 0, 0, retErrno | uint32(syscall.EPERM)}
	allow := sockFilter{ret, 0, 0, retAllow}
	var filter []sockFilter
	for _, way := range entries {
		body := []sockFilter{{ldAbs, 0, 0, 0}} // seccomp_data.nr
		for _, number := range way.other {
			body = append(body, sockFilter{jeq, 0, 1, number}, deny)
		}
		command := []sockFilter{{ldAbs, 0, 0, 24}} // the low half of seccomp_data.args[1]
		for _, value := range setAttributeIoctls {
			command = append(command, sockFilter{jeq, 0, 1, value}, deny)
		}
		command = append(command, allow)
		for _, number := range way.ioctls {
			body = append(append(body, sockFilter{jeq, 0, uint8(len(command)), number}), command...)
		}
		body = append(body, allow)
		filter = append(append(filter, sockFilter{ldAbs, 0, 0, 4}, sockFilter{jeq, 0, uint8(len(body)), way.arch}), body...)
	}
	return append(filter, allow)
}

// installAttributeFilter applies the filter to every thread of this process and so to all it starts. The job's root
// could otherwise trace its first process and make the call from a thread without the filter.
func installAttributeFilter() error {
	const filterFlagTsync = 1
	filter := attributeFilter()
	program := sockFprog{Len: uint16(len(filter)), Filter: &filter[0]}
	other, _, errno := syscall.RawSyscall(sysSeccomp, seccompSetModeFilter, filterFlagTsync, uintptr(unsafe.Pointer(&program)))
	if errno != 0 {
		return errno
	}
	if other != 0 {
		return fmt.Errorf("thread %d could not take the filter", other)
	}
	return nil
}
