package main

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"io"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"syscall"
	"testing"
)

type taskReadFixture struct {
	data  []byte
	reads int
}

func (m *taskReadFixture) ReadAt(dst []byte, off int64) (int, error) {
	m.reads++
	if off < 0 || off >= int64(len(m.data)) {
		return 0, io.EOF
	}
	n := copy(dst, m.data[off:])
	if n < len(dst) {
		return n, io.EOF
	}
	return n, nil
}

func TestExecVectorReadCounts(t *testing.T) {
	for _, page := range []int{4096, 65536} {
		for _, count := range []int{0, 100, 1000} {
			t.Run(fmt.Sprintf("%d/%d", page, count), func(t *testing.T) {
				for _, prefix := range []string{"arg-", "env="} {
					base := page * 4
					m := &taskReadFixture{data: make([]byte, base+32*count+page)}
					want := make([]string, count)
					for i := range count {
						want[i] = fmt.Sprintf("%s%d", prefix, i)
						addr := base + i*32
						binary.LittleEndian.PutUint64(m.data[page+i*8:], uint64(addr))
						copy(m.data[addr:], want[i])
					}
					got, err := newExecMemory(m, page).stringArray(uint64(page))
					if err != nil || !reflect.DeepEqual(got, want) {
						t.Fatalf("%s: read %d of %d entries: %v", prefix, len(got), count, err)
					}
					expected := 1 + (count*8)/page
					if count != 0 {
						expected += (32*count-1)/page + 1
					}
					// One read per vector or data page for this packed fixture. The
					// previous reader made 2N+1 ReadAt calls for short strings.
					if m.reads != expected {
						t.Fatalf("%s: read %d times, want %d", prefix, m.reads, expected)
					}
				}
			})
		}
	}
}

func TestExecMemoryBoundaries(t *testing.T) {
	const page = 4096
	m := &taskReadFixture{data: make([]byte, 3*page+10)}
	copy(m.data[page-2:], "four\x00")
	copy(m.data[3*page+4:], "end\x00")
	copy(m.data[3*page+8:], "xx")
	r := newExecMemory(m, page)
	for _, tc := range []struct {
		addr uint64
		want string
	}{
		{page - 2, "four"},
		{3*page + 4, "end"},
	} {
		if got, err := r.cString(tc.addr); got != tc.want || err != nil {
			t.Fatalf("string at %#x = %q, %v", tc.addr, got, err)
		}
	}
	if _, err := r.cString(3*page + 8); err == nil {
		t.Fatal("unterminated string must not use bytes beyond a short read")
	}
	if _, err := r.cString(^uint64(0)); err == nil {
		t.Fatal("out-of-range address was accepted")
	}
	// A vector with one pointer crossing the page boundary. The next NULL
	// terminates the vector, regardless of what follows in that page.
	binary.LittleEndian.PutUint64(m.data[2*page-4:], page-2)
	if got, err := newExecMemory(m, page).stringArray(2*page - 4); err != nil || !reflect.DeepEqual(got, []string{"four"}) {
		t.Fatalf("split pointer = %q, %v", got, err)
	}
}

func TestExecVectorPreservesBytesAndFirstPreference(t *testing.T) {
	const page = 4096
	env := []string{"FABRIC_SPAN=remote", "FABRIC_SPAN=local", "X=\xff"}
	m := &taskReadFixture{data: make([]byte, 2*page)}
	for i, s := range env {
		addr := page + i*32
		binary.LittleEndian.PutUint64(m.data[64+i*8:], uint64(addr))
		copy(m.data[addr:], s)
	}
	got, err := newExecMemory(m, page).stringArray(64)
	if err != nil || !reflect.DeepEqual(got, env) || preferenceFromEnv(got) != PreferRemote || allText(got...) {
		t.Fatalf("env read changed raw bytes or preference: %q, %v", got, err)
	}
	copy(m.data[page:], "FABRIC_SPAN=local\x00")
	got, err = newExecMemory(m, page).stringArray(64)
	if err != nil || preferenceFromEnv(got) != PreferLocal {
		t.Fatalf("next exec did not see its new preference: %q, %v", got, err)
	}
	readCount := m.reads
	if empty, err := newExecMemory(m, page).stringArray(0); err != nil || len(empty) != 0 || m.reads != readCount {
		t.Fatalf("null vector was read: %q, %v", empty, err)
	}
	binary.LittleEndian.PutUint64(m.data[64:], uint64(len(m.data)))
	if got, err := newExecMemory(m, page).stringArray(64); err == nil {
		t.Fatalf("unreadable pointer was accepted: %q", got)
	}
	binary.LittleEndian.PutUint64(m.data[len(m.data)-8:], 2*page-20)
	copy(m.data[len(m.data)-20:], strings.Repeat("A", 10)+"\x00")
	if got, err := newExecMemory(m, page).stringArray(uint64(len(m.data) - 8)); err == nil {
		t.Fatalf("missing vector terminator was accepted: %q", got)
	}
}

func TestNoPeerContinuesExecWithoutReadingItsArgs(t *testing.T) {
	s := &supervisor{m: &member{cpus: 1}}
	tid := syscall.Gettid()
	redirect, decision, tgid, _ := s.decide(-1, &seccompNotif{Pid: uint32(tid), Nr: nrExecve}, tid, "root")
	if redirect != nil || decision != (Decision{Local, ReasonNoRemoteSlot}) || tgid != os.Getpid() || !countsAsLoad(decision.Reason) {
		t.Fatalf("no-peer continuation: redirect %v, decision %+v, tgid %d", redirect, decision, tgid)
	}
}

func TestPlacedInputRejectsNullDescriptorsWithDifferentSemantics(t *testing.T) {
	for _, tc := range []struct {
		name  string
		flags int
		want  StdinMode
	}{
		{"read-only", syscall.O_RDONLY, StdinNull},
		{"write-only", syscall.O_WRONLY, ""},
		{"read-write", syscall.O_RDWR, ""},
		{"nonblocking", syscall.O_NONBLOCK, ""},
		{"close-on-exec", syscall.O_CLOEXEC, ""},
		{"path only", 0x200000, ""}, // Linux O_PATH
	} {
		t.Run(tc.name, func(t *testing.T) {
			fd, err := syscall.Open("/dev/null", tc.flags, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer syscall.Close(fd)
			if mode := placedInputFD(syscall.Gettid(), fd); mode != tc.want {
				t.Errorf("placement mode = %q; want %q", mode, tc.want)
			}
		})
	}
}

func TestForeignNamespaceNamesWhatACallerDoesNotShare(t *testing.T) {
	const newTime = 0x80
	for _, c := range []struct {
		want            string
		clone, unshared uintptr
	}{
		{want: ""},
		{want: "mnt", clone: syscall.CLONE_NEWNS},
		{want: "pid", clone: syscall.CLONE_NEWPID},
		{want: "pid_for_children", unshared: syscall.CLONE_NEWPID},
		{want: "net", clone: syscall.CLONE_NEWNET},
		{want: "ipc", clone: syscall.CLONE_NEWIPC},
		{want: "uts", clone: syscall.CLONE_NEWUTS},
		{want: "cgroup", clone: syscall.CLONE_NEWCGROUP},
		{want: "time", unshared: newTime},
		{want: "user", clone: syscall.CLONE_NEWUSER},
	} {
		t.Run("caller:"+c.want, func(t *testing.T) {
			attr := &syscall.SysProcAttr{Cloneflags: c.clone, Unshareflags: c.unshared}
			if c.want != "" && os.Geteuid() != 0 {
				// The user namespace gives an unprivileged test the right to make the others. It is compared last.
				attr.Cloneflags |= syscall.CLONE_NEWUSER
			}
			child := exec.Command("sleep", "60")
			child.SysProcAttr = attr
			if err := child.Start(); err != nil {
				t.Skipf("this host refuses the namespace: %v", err)
			}
			defer child.Wait()
			defer child.Process.Kill()
			if got := foreignNamespace(child.Process.Pid); got != c.want {
				t.Fatalf("foreignNamespace = %q, want %q", got, c.want)
			}
		})
	}
	if foreignNamespace(1<<30) == "" {
		t.Fatal("a task that does not exist shares every namespace")
	}
}

func TestDrainedPipeIsAnEmptyPipeWithoutWriters(t *testing.T) {
	self := syscall.Gettid()
	probe, err := pidfdOpen(self, pidfdThread)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.Close(probe)
	dup, _, e := syscall.RawSyscall(sysPidfdGetfd, uintptr(probe), 0, 0)
	if e == syscall.EPERM {
		t.Skip("pidfd_getfd is not permitted here, as under Docker's default seccomp profile; guest-proof.sh covers it in a guest")
	}
	if e == 0 {
		syscall.Close(int(dup))
	}
	pipe := func() (*os.File, *os.File) {
		r, w, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { r.Close(); w.Close() })
		return r, w
	}

	r, w := pipe()
	if drainedPipe(self, int(r.Fd())) {
		t.Error("a pipe with a writer is not drained")
	}
	w.Close()
	if !drainedPipe(self, int(r.Fd())) {
		t.Error("an empty pipe without writers is drained")
	}

	r, w = pipe()
	w.Write([]byte("left"))
	w.Close()
	if drainedPipe(self, int(r.Fd())) {
		t.Error("a pipe with unread bytes is not drained")
	}

	file, err := os.CreateTemp(t.TempDir(), "plain")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if drainedPipe(self, int(file.Fd())) {
		t.Error("a regular file is not a drained pipe")
	}
}

func TestMentionsDevShmLooksAtPathArgvAndEnvironment(t *testing.T) {
	for _, c := range []struct {
		cwd, file string
		argv, env []string
		mentioned bool
	}{
		{"/work", "/bin/cat", []string{"cat", "/dev/shm/x"}, nil, true},
		{"/work", "/dev/shm/tool", []string{"tool"}, nil, true},
		{"/work", "/usr/bin/make", []string{"make"}, []string{"TMPDIR=/dev/shm"}, true},
		{"/dev/shm", "/bin/sh", []string{"sh", "-c", "echo marker > result"}, nil, true},
		{"/work", "/bin/cat", []string{"cat", "/tmp/x"}, []string{"TMPDIR=/tmp"}, false},
	} {
		if got := mentionsPath("/dev/shm", c.cwd, c.file, c.argv, c.env); got != c.mentioned {
			t.Errorf("mentionsPath(/dev/shm, %q, %q, %q, %q) = %v", c.cwd, c.file, c.argv, c.env, got)
		}
	}
}

// socketStdinChild marks its inherited stdin close-on-exec when asked, waits for the test to inspect it, then execs a
// program that reports whether fd 0 is open.
func socketStdinChild(mode string) int {
	if mode == "close-on-exec" {
		syscall.CloseOnExec(0)
	}
	fmt.Println("ready")
	if _, err := os.NewFile(3, "go").Read(make([]byte, 1)); err != nil {
		return 1
	}
	fmt.Fprintln(os.Stderr, syscall.Exec("/bin/sh", []string{"sh", "-c",
		"if [ -e /proc/$$/fd/0 ]; then echo open; else echo closed; fi"}, nil))
	return 1
}

func TestCloseOnExecSocketStdinStaysLocal(t *testing.T) {
	for _, tc := range []struct {
		mode    string
		sockets int
		after   string
	}{{"inherited", 1, "open"}, {"close-on-exec", 0, "closed"}} {
		t.Run(tc.mode, func(t *testing.T) {
			pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
			if err != nil {
				t.Fatal(err)
			}
			ours, theirs := os.NewFile(uintptr(pair[0]), "parent"), os.NewFile(uintptr(pair[1]), "stdin")
			defer ours.Close()
			resume, proceed, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			defer proceed.Close()
			cmd := exec.CommandContext(t.Context(), os.Args[0], "__socket-stdin", tc.mode)
			cmd.Stdin, cmd.Stderr, cmd.ExtraFiles = theirs, os.Stderr, []*os.File{resume}
			stdout, err := cmd.StdoutPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			theirs.Close()
			resume.Close()
			lines := bufio.NewReader(stdout)
			if line, err := lines.ReadString('\n'); err != nil || line != "ready\n" {
				t.Fatalf("child was not ready: %q, %v", line, err)
			}
			pid := cmd.Process.Pid
			target, err := os.Readlink(fmt.Sprintf("/proc/%d/fd/0", pid))
			if err != nil || !strings.HasPrefix(target, "socket:") {
				t.Fatalf("child stdin is %q, %v", target, err)
			}
			probe, err := pidfdOpen(pid, pidfdThread)
			if err != nil {
				t.Fatal(err)
			}
			dup, _, denied := syscall.Syscall(sysPidfdGetfd, uintptr(probe), 0, 0)
			syscall.Close(probe)
			if denied == 0 {
				syscall.Close(int(dup))
				if got := relayableSocketStdio(pid, [3]string{target}); got != tc.sockets {
					t.Errorf("relayable sockets = %b, want %b", got, tc.sockets)
				}
			}
			if mode := placedStdin(pid); mode != "" {
				t.Errorf("a socket has stdin mode %q without a relay", mode)
			}
			if _, err := proceed.Write([]byte{1}); err != nil {
				t.Fatal(err)
			}
			if line, err := lines.ReadString('\n'); err != nil || line != tc.after+"\n" {
				t.Errorf("fd 0 after exec is %q, %v; want %s", line, err, tc.after)
			}
			if err := cmd.Wait(); err != nil {
				t.Error(err)
			}
			if denied == syscall.EPERM {
				t.Skip("pidfd_getfd is not permitted here, as under Docker's default seccomp profile")
			}
			if denied != 0 {
				t.Fatal(denied)
			}
		})
	}
}
