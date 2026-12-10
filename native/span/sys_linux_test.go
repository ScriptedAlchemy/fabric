package main

import (
	"os"
	"syscall"
	"testing"
)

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
		if got := mentionsDevShm(c.cwd, c.file, c.argv, c.env); got != c.mentioned {
			t.Errorf("mentionsDevShm(%q, %q, %q, %q) = %v", c.cwd, c.file, c.argv, c.env, got)
		}
	}
}
