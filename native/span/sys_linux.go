package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

// Linux prctl options are architecture-independent; syscall omits this one on amd64.
const prSetNoNewPrivs = 38

const (
	seccompSetModeFilter   = 1
	filterFlagNewListener  = 1 << 3
	filterFlagWaitKillable = 1 << 5
	retAllow               = 0x7fff0000
	retUserNotif           = 0x7fc00000

	ioctlNotifRecv    = 0xC0502100
	ioctlNotifSend    = 0xC0182101
	ioctlNotifIDValid = 0x40082102
	notifFlagContinue = 1

	atFdcwd = -100
)

type sockFilter struct {
	Code   uint16
	Jt, Jf uint8
	K      uint32
}

type sockFprog struct {
	Len    uint16
	_      [6]byte
	Filter *sockFilter
}

type seccompNotif struct {
	ID    uint64
	Pid   uint32
	Flags uint32
	Nr    int32
	Arch  uint32
	IP    uint64
	Args  [6]uint64
}

type seccompResp struct {
	ID    uint64
	Val   int64
	Error int32
	Flags uint32
}

// execFilter sends execve and execveat to the listener and allows everything else.
func execFilter() []sockFilter {
	const ldAbs, jeq, ret = 0x20, 0x15, 0x06
	return []sockFilter{
		{ldAbs, 0, 0, 4}, // seccomp_data.arch
		{jeq, 1, 0, auditArch},
		{ret, 0, 0, retAllow},
		{ldAbs, 0, 0, 0}, // seccomp_data.nr
		{jeq, 2, 0, nrExecve},
		{jeq, 1, 0, nrExecveat},
		{ret, 0, 0, retAllow},
		{ret, 0, 0, retUserNotif},
	}
}

// installExecFilter applies the filter to the calling thread and returns the listener.
func installExecFilter() (int, error) {
	if os.Geteuid() != 0 {
		if _, _, e := syscall.RawSyscall(syscall.SYS_PRCTL, prSetNoNewPrivs, 1, 0); e != 0 {
			return -1, fmt.Errorf("no_new_privs: %w", e)
		}
	}
	f := execFilter()
	prog := sockFprog{Len: uint16(len(f)), Filter: &f[0]}
	fd, _, e := syscall.RawSyscall(sysSeccomp, seccompSetModeFilter, filterFlagNewListener|filterFlagWaitKillable, uintptr(unsafe.Pointer(&prog)))
	if e == syscall.EINVAL {
		fd, _, e = syscall.RawSyscall(sysSeccomp, seccompSetModeFilter, filterFlagNewListener, uintptr(unsafe.Pointer(&prog)))
	}
	if e != 0 {
		return -1, fmt.Errorf("seccomp: %w", e)
	}
	return int(fd), nil
}

// ioctlPtr asks again after a signal. The kernel does not restart a listener's requests by itself, and an exec whose
// answer was interrupted would wait for ever.
func ioctlPtr(fd int, req uintptr, p unsafe.Pointer) syscall.Errno {
	for {
		if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), req, uintptr(p)); e != syscall.EINTR {
			return e
		}
	}
}

// pollIn waits until fd is readable and reports whether it hung up instead. An error alone is no hang-up: a listener's
// poll reports one when a signal reaches this thread while it waits for the filter's lock.
func pollIn(fd int) (hup bool, err error) {
	pfd := struct {
		fd             int32
		events, revent int16
	}{int32(fd), 0x1, 0}
	for {
		_, _, e := syscall.Syscall6(syscall.SYS_PPOLL, uintptr(unsafe.Pointer(&pfd)), 1, 0, 0, 0, 0)
		if e == syscall.EINTR || e == 0 && pfd.revent == pollErrFlag {
			continue
		}
		if e != 0 {
			return false, e
		}
		return pfd.revent&pollInFlag == 0 && pfd.revent&pollHupFlag != 0, nil
	}
}

func openTaskMemory(tid int) (*os.File, error) {
	return os.OpenFile("/proc/"+strconv.Itoa(tid)+"/mem", os.O_RDWR|syscall.O_CLOEXEC, 0)
}

const maxString = 1 << 17

// execMemory is an ephemeral read cache for one exec vector or path. A page is
// never read through a boundary, and a short read only makes its prefix usable.
// Do not reuse bytes from another notification.
type execMemory struct {
	mem   io.ReaderAt
	size  uint64
	next  int
	pages [8]execPage
}

type execPage struct {
	base uint64
	data []byte
	n    int
	err  error
}

func newExecMemory(mem io.ReaderAt, pageSize int) *execMemory {
	return &execMemory{mem: mem, size: uint64(pageSize)}
}

func (r *execMemory) slab(addr uint64) ([]byte, error) {
	if addr > math.MaxInt64 {
		return nil, errors.New("invalid task address")
	}
	base := addr - addr%r.size
	offset := int(addr - base)
	for i := range r.pages {
		if p := &r.pages[i]; p.data != nil && p.base == base {
			if offset < p.n {
				return p.data[offset:p.n], nil
			}
			return nil, p.err
		}
	}
	p := &r.pages[r.next]
	r.next = (r.next + 1) % len(r.pages)
	if p.data == nil {
		p.data = make([]byte, int(r.size))
	}
	p.base = base
	p.n, p.err = r.mem.ReadAt(p.data, int64(base))
	if p.err == nil {
		p.err = io.ErrUnexpectedEOF
	}
	if offset >= p.n {
		return nil, p.err
	}
	return p.data[offset:p.n], nil
}

func (r *execMemory) cString(addr uint64) (string, error) {
	var out []byte
	for len(out) < maxString {
		buf, err := r.slab(addr + uint64(len(out)))
		if err != nil {
			return "", err
		}
		buf = buf[:min(len(buf), maxString-len(out))]
		if k := bytes.IndexByte(buf, 0); k >= 0 {
			if len(out) == 0 {
				return string(buf[:k]), nil
			}
			return string(append(out, buf[:k]...)), nil
		}
		out = append(out, buf...)
	}
	return "", errors.New("string too long")
}

// stringArray reads a NULL-terminated array of string pointers such as argv or envp.
func (r *execMemory) stringArray(addr uint64) ([]string, error) {
	return r.stringArrayPrefix(addr, 0)
}

// A zero limit reads the entire vector.
func (r *execMemory) stringArrayPrefix(addr uint64, limit int) ([]string, error) {
	out := []string{}
	if addr == 0 {
		return out, nil
	}
	// Copy the current batch of pointers before looking up strings. A string
	// read may evict and reuse the pointer page's cache slot.
	var pointers [512]uint64
	for i := 0; i <= 1<<16; {
		buf, err := r.slab(addr)
		if err != nil {
			return nil, err
		}
		n := min(len(buf)/8, len(pointers), (1<<16)+1-i)
		if n == 0 {
			// An unaligned pointer may straddle two readable pages. Read
			// the missing bytes without crossing any other boundary.
			var word [8]byte
			used := copy(word[:], buf)
			rest, err := r.slab(addr + uint64(used))
			if err != nil {
				return nil, err
			}
			if len(rest) < 8-used {
				return nil, io.ErrUnexpectedEOF
			}
			copy(word[used:], rest)
			pointers[0] = binary.LittleEndian.Uint64(word[:])
			n = 1
		} else {
			for j := range n {
				pointers[j] = binary.LittleEndian.Uint64(buf[j*8:])
			}
		}
		for _, p := range pointers[:n] {
			if p == 0 {
				return out, nil
			}
			s, err := r.cString(p)
			if err != nil {
				return nil, err
			}
			out = append(out, s)
			if len(out) == limit {
				return out, nil
			}
		}
		addr += uint64(8 * n)
		i += n
	}
	return nil, errors.New("array too long")
}

const (
	sysPidfdOpen    = 434
	sysPidfdGetfd   = 438
	pollInFlag      = 0x1
	pollErrFlag     = 0x8
	pollHupFlag     = 0x10
	pidfdThread     = syscall.O_EXCL // PIDFD_THREAD, Linux 6.9
	pfNprocExceeded = 0x1000
)

// pidfdOpen returns a close-on-exec descriptor that becomes readable when the process, or with pidfdThread the
// thread, exits.
func pidfdOpen(pid, flags int) (int, error) {
	fd, _, e := syscall.RawSyscall(sysPidfdOpen, uintptr(pid), uintptr(flags), 0)
	if e != 0 {
		return -1, e
	}
	return int(fd), nil
}

// exited reports whether a pidfd's process has exited, without waiting.
func exited(pidfd int) bool {
	pfd := struct {
		fd             int32
		events, revent int16
	}{int32(pidfd), 0x1, 0}
	var zero syscall.Timespec
	n, _, e := syscall.Syscall6(syscall.SYS_PPOLL, uintptr(unsafe.Pointer(&pfd)), 1, uintptr(unsafe.Pointer(&zero)), 0, 0, 0)
	return e == 0 && n == 1
}

// drainedPipe reports whether a task's descriptor is a pipe that is empty and has no writer left. Reading it gives
// end of file at once, as /dev/null does, and nothing can write to it again unless a process reopens it through
// /proc. It polls the task's own open file, taken with pidfd_getfd: a pipe opened again through /proc would not
// report the hang-up to a reader that never saw a writer.
func drainedPipe(tid, fd int) bool {
	pidfd, err := pidfdOpen(tid, pidfdThread)
	if err != nil {
		return false
	}
	defer syscall.Close(pidfd)
	dup, _, e := syscall.RawSyscall(sysPidfdGetfd, uintptr(pidfd), uintptr(fd), 0)
	if e != 0 {
		return false
	}
	defer syscall.Close(int(dup))
	pfd := struct {
		fd              int32
		events, revents int16
	}{int32(dup), pollInFlag, 0}
	var zero syscall.Timespec
	n, _, e := syscall.Syscall6(syscall.SYS_PPOLL, uintptr(unsafe.Pointer(&pfd)), 1, uintptr(unsafe.Pointer(&zero)), 0, 0, 0)
	return e == 0 && n == 1 && pfd.revents&pollHupFlag != 0 && pfd.revents&pollInFlag == 0
}

// placedStdin reports the only input descriptors a placed process can reproduce without consuming another
// process's input or sharing a file offset. A pipe with data, a pipe with a writer, and a regular file stay local.
func placedStdin(tid int) StdinMode {
	return placedInputFD(tid, 0)
}

// relayableSocketStdio recognizes the anonymous stream socket pairs used for subprocess
// pipes. The peer credential ties the pair to this process's parent. Named
// sockets and inherited connection sockets keep their original kernel.
func relayableSocketStdio(tid int, targets [3]string) int {
	if !slices.ContainsFunc(targets[:], func(target string) bool {
		return strings.HasPrefix(target, "socket:")
	}) {
		return 0
	}
	parent, err := taskStatusField(tid, "PPid")
	if err != nil || parent <= 0 {
		return 0
	}
	pidfd, err := pidfdOpen(tid, pidfdThread)
	if err != nil {
		return 0
	}
	defer syscall.Close(pidfd)
	var sockets int
	names := make(map[string]bool, 3)
	for fd, name := range targets {
		if !strings.HasPrefix(name, "socket:") {
			continue
		}
		if names[name] {
			return 0 // Duplicated fds must keep a single shared file description.
		}
		names[name] = true
		// A duplicate has its own close-on-exec flag, so read the task's. The exec closes such a descriptor.
		if flags, err := descriptorFlags(tid, fd); err != nil || flags&syscall.O_CLOEXEC != 0 {
			continue
		}
		dup, _, errno := syscall.Syscall(sysPidfdGetfd, uintptr(pidfd), uintptr(fd), 0)
		if errno == 0 {
			if parentSocket(int(dup), parent) {
				sockets |= 1 << fd
			}
			syscall.Close(int(dup))
		}
	}
	return sockets
}

// descriptorFlags reads a task's own descriptor flags, close-on-exec included.
func descriptorFlags(tid, fd int) (uint64, error) {
	info, err := os.ReadFile("/proc/" + strconv.Itoa(tid) + "/fdinfo/" + strconv.Itoa(fd))
	if err != nil {
		return 0, err
	}
	for _, line := range strings.Split(string(info), "\n") {
		if v, ok := strings.CutPrefix(line, "flags:"); ok {
			return strconv.ParseUint(strings.TrimSpace(v), 8, 64)
		}
	}
	return 0, errors.New("descriptor has no flags")
}

func parentSocket(fd, parent int) bool {
	flags, _, errno := syscall.Syscall(syscall.SYS_FCNTL, uintptr(fd), syscall.F_GETFL, 0)
	if errno != 0 || flags != syscall.O_RDWR {
		return false
	}
	kind, err := syscall.GetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_TYPE)
	if err != nil || kind != syscall.SOCK_STREAM {
		return false
	}
	if !unnamedUnixAddress(fd, syscall.SYS_GETSOCKNAME) || !unnamedUnixAddress(fd, syscall.SYS_GETPEERNAME) {
		return false
	}
	cred, err := syscall.GetsockoptUcred(fd, syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	return err == nil && int(cred.Pid) == parent
}

func unnamedUnixAddress(fd int, call uintptr) bool {
	var addr syscall.RawSockaddrUnix
	size := uint32(unsafe.Sizeof(addr))
	_, _, errno := syscall.Syscall(call, uintptr(fd), uintptr(unsafe.Pointer(&addr)), uintptr(unsafe.Pointer(&size)))
	// A Linux unnamed Unix address consists of sa_family_t alone. A leading
	// NUL with a longer address instead identifies an abstract socket.
	return errno == 0 && addr.Family == syscall.AF_UNIX && size == uint32(unsafe.Offsetof(addr.Path))
}

func placedInputFD(tid, fd int) StdinMode {
	task := "/proc/" + strconv.Itoa(tid)
	num := strconv.Itoa(fd)
	var st syscall.Stat_t
	if syscall.Stat(task+"/fd/"+num, &st) != nil {
		return ""
	}
	switch st.Mode & syscall.S_IFMT {
	case syscall.S_IFCHR:
		// Linux encodes the null character device (major 1, minor 3) as 0x103.
		if st.Rdev != 0x103 {
			return ""
		}
	case syscall.S_IFIFO:
	default:
		return ""
	}
	flags, err := descriptorFlags(tid, fd)
	// fdinfo uses the kernel's flag, not libc's O_LARGEFILE (zero on 64-bit).
	// Only a plain read descriptor is mirrored. Do not change O_NONBLOCK, O_PATH, or close-on-exec
	// into a blocking descriptor that the program inherits. O_LARGEFILE is transparent here.
	if err != nil || flags&^kernelLargeFile != syscall.O_RDONLY {
		return ""
	}
	if st.Mode&syscall.S_IFMT == syscall.S_IFCHR {
		return StdinNull
	}
	if name, err := os.Readlink(task + "/fd/" + num); err == nil && strings.HasPrefix(name, "pipe:") && drainedPipe(tid, fd) {
		return StdinEOF
	}
	return ""
}

// namespaceKinds are the entries of /proc/TID/ns. The two for_children entries name the namespaces a task's children start
// in: after unshare(CLONE_NEWPID) the caller keeps its own PID namespace and only its children get the new one.
var namespaceKinds = [...]string{"mnt", "pid", "pid_for_children", "net", "ipc", "uts", "cgroup", "time", "time_for_children", "user"}

// foreignNamespace names the first kind of namespace a task, or a child it would fork, does not share with this process,
// or is empty when it shares them all. A kind this kernel does not have is shared. One that cannot be read is not.
func foreignNamespace(tid int) string {
	for _, kind := range namespaceKinds {
		var ours, theirs syscall.Stat_t
		if err := syscall.Stat("/proc/self/ns/"+kind, &ours); err == syscall.ENOENT {
			continue
		} else if err != nil {
			return kind
		}
		// A new PID namespace whose first process has not been forked has no entry to read.
		if syscall.Stat("/proc/"+strconv.Itoa(tid)+"/ns/"+kind, &theirs) != nil || ours.Dev != theirs.Dev || ours.Ino != theirs.Ino {
			return kind
		}
	}
	return ""
}

// taskFlags reads a task's PF_* flags, the ninth field of /proc/TID/stat.
func taskFlags(tid int) (uint64, error) {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(tid) + "/stat")
	if err != nil {
		return 0, err
	}
	fields := strings.Fields(string(b[bytes.LastIndexByte(b, ')')+1:]))
	if len(fields) < 7 {
		return 0, fmt.Errorf("short stat for %d", tid)
	}
	return strconv.ParseUint(fields[6], 10, 64)
}

func taskStatusField(tid int, field string) (int, error) {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(tid) + "/status")
	if err != nil {
		return 0, err
	}
	for _, line := range strings.Split(string(b), "\n") {
		if v, ok := strings.CutPrefix(line, field+":"); ok {
			return strconv.Atoi(strings.TrimSpace(v))
		}
	}
	return 0, fmt.Errorf("no %s in status", field)
}

const (
	tcgets = 0x5401
	tcsets = 0x5402
)

func isTerminal(fd int) bool {
	var t syscall.Termios
	return ioctlPtr(fd, tcgets, unsafe.Pointer(&t)) == 0
}

// stdinIsTerminal opens the caller's fd 0 and asks whether it is a terminal.
func stdinIsTerminal(tid int) bool {
	var st syscall.Stat_t
	path := "/proc/" + strconv.Itoa(tid) + "/fd/0"
	if syscall.Stat(path, &st) != nil || st.Mode&syscall.S_IFMT != syscall.S_IFCHR {
		return false
	}
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOCTTY|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return false
	}
	defer syscall.Close(fd)
	return isTerminal(fd)
}

// inheritsDescriptor reports a descriptor above 2 without close-on-exec. The other member could not give it to the
// process: a log, lock or jobserver descriptor would be missing there.
func inheritsDescriptor(tid int) bool {
	dir := "/proc/" + strconv.Itoa(tid)
	entries, err := os.ReadDir(dir + "/fd")
	if err != nil {
		return true
	}
	for _, e := range entries {
		n, err := strconv.Atoi(e.Name())
		if err != nil || n <= 2 {
			continue
		}
		if flags, err := descriptorFlags(tid, n); err != nil || flags&syscall.O_CLOEXEC == 0 {
			return true
		}
	}
	return false
}

// makeRaw puts a terminal in raw mode with echo off.
func makeRaw(fd int) {
	var t syscall.Termios
	if ioctlPtr(fd, tcgets, unsafe.Pointer(&t)) != 0 {
		return
	}
	t.Iflag &^= syscall.IGNBRK | syscall.BRKINT | syscall.PARMRK | syscall.ISTRIP | syscall.INLCR | syscall.IGNCR | syscall.ICRNL | syscall.IXON
	t.Oflag &^= syscall.OPOST
	t.Lflag &^= syscall.ECHO | syscall.ECHONL | syscall.ICANON | syscall.ISIG | syscall.IEXTEN
	t.Cflag &^= syscall.CSIZE | syscall.PARENB
	t.Cflag |= syscall.CS8
	t.Cc[syscall.VMIN] = 1
	t.Cc[syscall.VTIME] = 0
	ioctlPtr(fd, tcsets, unsafe.Pointer(&t))
}

// dieBySignal ends the process with sig's default action, or with 128+sig if that does not end it.
func dieBySignal(sig int) {
	type sigaction struct {
		handler  uintptr
		flags    uint64
		restorer uintptr
		mask     uint64
	}
	act := sigaction{}
	syscall.RawSyscall6(syscall.SYS_RT_SIGACTION, uintptr(sig), uintptr(unsafe.Pointer(&act)), 0, 8, 0, 0)
	set := uint64(1) << (sig - 1)
	syscall.RawSyscall6(syscall.SYS_RT_SIGPROCMASK, 1 /* SIG_UNBLOCK */, uintptr(unsafe.Pointer(&set)), 0, 8, 0, 0)
	tid := syscall.Gettid()
	syscall.Tgkill(syscall.Getpid(), tid, syscall.Signal(sig))
	os.Exit(128 + sig)
}

// execFn returns AT_EXECFN, the path this process was started with.
func execFn() string {
	aux, err := os.ReadFile("/proc/self/auxv")
	if err != nil {
		return ""
	}
	for i := 0; i+16 <= len(aux); i += 16 {
		if binary.LittleEndian.Uint64(aux[i:]) != 31 {
			continue
		}
		p := binary.LittleEndian.Uint64(aux[i+8:])
		mem, err := os.Open("/proc/self/mem")
		if err != nil {
			return ""
		}
		defer mem.Close()
		s, _ := newExecMemory(mem, os.Getpagesize()).cString(p)
		return s
	}
	return ""
}

func uname() (release, machine string) {
	var u syscall.Utsname
	syscall.Uname(&u)
	str := func(b [65]int8) string {
		out := make([]byte, 0, len(b))
		for _, c := range b {
			if c == 0 {
				break
			}
			out = append(out, byte(c))
		}
		return string(out)
	}
	return str(u.Release), str(u.Machine)
}
