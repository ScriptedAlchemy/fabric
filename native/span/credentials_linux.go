package main

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"os"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

var errCredentialWireLimit = errors.New("credentials exceed Span wire limits")

const (
	rlimInfinity  = ^uint64(0)
	rlimResources = 16
)

func (s Spawn) hasCredentials() bool {
	return s.UID != nil || s.GID != nil || s.Groups != nil || s.Umask != nil || s.Rlimits != nil
}

// callerCredentials reads what a redirected process must start with: the caller's effective uid and gid, its
// supplementary groups, umask and every resource limit.
func callerCredentials(tid int) (Spawn, error) {
	status, err := os.ReadFile("/proc/" + strconv.Itoa(tid) + "/status")
	if err != nil {
		return Spawn{}, err
	}
	c, err := credentialsFromStatus(status)
	if err != nil {
		return Spawn{}, err
	}
	for resource := range rlimResources {
		var l syscall.Rlimit
		if _, _, e := syscall.RawSyscall6(syscall.SYS_PRLIMIT64, uintptr(tid), uintptr(resource), 0, uintptr(unsafe.Pointer(&l)), 0, 0); e != 0 {
			return Spawn{}, e
		}
		soft, err := wireLimit(l.Cur)
		if err != nil {
			return Spawn{}, err
		}
		hard, err := wireLimit(l.Max)
		if err != nil {
			return Spawn{}, err
		}
		c.Rlimits = append(c.Rlimits, Rlimit{Resource: resource, Soft: soft, Hard: hard})
	}
	return c, nil
}

func credentialsFromStatus(status []byte) (Spawn, error) {
	var c Spawn
	var err error
	fields := map[string][]string{}
	for _, line := range strings.Split(string(status), "\n") {
		if name, value, ok := strings.Cut(line, ":"); ok {
			fields[name] = strings.Fields(value)
		}
	}
	id := func(name string) (*uint32, error) {
		if len(fields[name]) < 2 {
			return nil, fmt.Errorf("no effective %s", name)
		}
		n, err := strconv.ParseUint(fields[name][1], 10, 32)
		v := uint32(n)
		return &v, err
	}
	if c.UID, err = id("Uid"); err != nil {
		return c, err
	}
	if c.GID, err = id("Gid"); err != nil {
		return c, err
	}
	if err := checkGroupCount(len(fields["Groups"])); err != nil {
		return Spawn{}, fmt.Errorf("%w: %v", errCredentialWireLimit, err)
	}
	groups := make([]uint32, 0, len(fields["Groups"]))
	for _, g := range fields["Groups"] {
		n, err := strconv.ParseUint(g, 10, 32)
		if err != nil {
			return c, err
		}
		groups = append(groups, uint32(n))
	}
	c.Groups = &groups
	if len(fields["Umask"]) != 1 {
		return c, fmt.Errorf("no umask")
	}
	umask, err := strconv.ParseUint(fields["Umask"][0], 8, 9)
	if err != nil {
		return c, err
	}
	c.Umask = ptrTo(int(umask))
	return c, nil
}

func ptrTo[T any](v T) *T { return &v }

// wireLimit is a limit as the frame carries it: nil for RLIM_INFINITY.
func wireLimit(n uint64) (*uint64, error) {
	if n == rlimInfinity {
		return nil, nil
	}
	if n > maxLimit {
		return nil, fmt.Errorf("%w: rlimit %d beyond 2^53-1", errCredentialWireLimit, n)
	}
	return &n, nil
}

// startAs starts file for a spawn that carries credentials through the __start role, which applies them and execs it.
// An exec that fails is returned as the error os.StartProcess would give. forked, when not nil, gets the child as soon
// as it exists, before the exec it waits for.
func startAs(file string, s Spawn, files []*os.File, sys *syscall.SysProcAttr, forked func(*os.Process)) (*os.Process, error) {
	pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	ours, theirs := os.NewFile(uintptr(pair[0]), "start"), os.NewFile(uintptr(pair[1]), "start")
	defer ours.Close()
	childFiles := append(append([]*os.File{}, files...), theirs)
	var program string
	var args []string
	var shimFile *os.File
	if useStaticStartShim() {
		memfd, err := memfdCreate("fabric-span-start")
		if err != nil {
			return nil, err
		}
		if _, err := syscall.Write(memfd, shimStartBytes); err != nil {
			syscall.Close(memfd)
			return nil, err
		}
		if _, err := syscall.Seek(memfd, 0, 0); err != nil {
			syscall.Close(memfd)
			return nil, err
		}
		// ProcAttr maps Files to descriptors 0,1,2, then the protocol socket at 3.
		// The memfd is passed separately as descriptor 4 and the trampoline reads
		// its spawn line from 3. The executable path is reached through fd 4.
		shimFile = os.NewFile(uintptr(memfd), "fabric-span-start")
		childFiles = append(childFiles, shimFile)
		program = "/proc/self/fd/4"
		args = []string{"fabric-span-start"}
	} else {
		self, _ := os.Executable()
		program = self
		args = []string{"fabric-span", "__start"}
	}
	process, err := os.StartProcess(program, args, &os.ProcAttr{Dir: s.Cwd, Env: s.Env,
		Files: childFiles, Sys: sys})
	theirs.Close()
	if shimFile != nil {
		shimFile.Close()
	}
	if err != nil {
		return nil, err
	}
	if forked != nil {
		forked(process)
	}
	s.Path = file
	ours.Write(append(Encode(s), '\n'))
	// The socket reaches end of file when the exec succeeds; a failed exec writes its errno first.
	reply, _ := bufio.NewReader(ours).ReadString('\n')
	if reply == "" {
		return process, nil
	}
	process.Wait()
	n, _ := strconv.Atoi(strings.TrimSpace(reply))
	return nil, &os.PathError{Op: "fork/exec", Path: file, Err: syscall.Errno(n)}
}

func useStaticStartShim() bool {
	return runtime.GOARCH == "arm64" && len(shimStartBytes) > 0 && len(shimStartBytes) >= 64
}

// runStart is the child of startAs: it applies the spawn's limits, umask and credentials, in that order so that
// raising a limit still has the member's privilege, and execs the program. It changes only what differs, so a member
// without privilege still starts a process whose caller had the member's own credentials.
func runStart() int {
	sock := os.NewFile(3, "start")
	line, err := bufio.NewReader(sock).ReadBytes('\n')
	f, derr := Decode(bytes.TrimSuffix(line, []byte("\n")))
	s, ok := f.(Spawn)
	if err != nil || derr != nil || !ok {
		fmt.Fprintln(sock, int(syscall.EINVAL))
		return 126
	}
	fail := func(err error) int {
		errno, ok := err.(syscall.Errno)
		if !ok {
			errno = syscall.EINVAL
		}
		fmt.Fprintln(sock, int(errno))
		return 126
	}
	for _, l := range s.Rlimits {
		limit := syscall.Rlimit{Cur: rlimInfinity, Max: rlimInfinity}
		if l.Soft != nil {
			limit.Cur = *l.Soft
		}
		if l.Hard != nil {
			limit.Max = *l.Hard
		}
		var now syscall.Rlimit
		if syscall.Getrlimit(l.Resource, &now) == nil && now == limit {
			continue
		}
		if _, _, e := syscall.RawSyscall6(syscall.SYS_PRLIMIT64, 0, uintptr(l.Resource), uintptr(unsafe.Pointer(&limit)), 0, 0, 0); e != 0 {
			return fail(e)
		}
	}
	if s.Umask != nil {
		syscall.Umask(*s.Umask)
	}
	if s.Groups != nil {
		groups := make([]int, len(*s.Groups))
		for i, g := range *s.Groups {
			groups[i] = int(g)
		}
		if now, err := syscall.Getgroups(); err != nil || !slices.Equal(now, groups) {
			if err := syscall.Setgroups(groups); err != nil {
				return fail(err)
			}
		}
	}
	if s.GID != nil && int(*s.GID) != syscall.Getegid() {
		if err := syscall.Setgid(int(*s.GID)); err != nil {
			return fail(err)
		}
	}
	if s.UID != nil && int(*s.UID) != syscall.Geteuid() {
		if err := syscall.Setuid(int(*s.UID)); err != nil {
			return fail(err)
		}
	}
	syscall.CloseOnExec(3)
	return fail(syscall.Exec(s.Path, s.Argv, s.Env))
}
