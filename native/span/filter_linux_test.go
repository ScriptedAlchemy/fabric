package main

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
)

// filteredShell installs the exec filter, hands its listener to descriptor 3 and becomes a shell that runs script.
func filteredShell(script string) int {
	runtime.LockOSThread()
	listener, err := installExecFilter()
	if err == nil {
		err = syscall.Sendmsg(3, []byte{0}, syscall.UnixRights(listener), nil, 0)
	}
	if err == nil {
		syscall.Close(listener)
		syscall.Close(3)
		err = syscall.Exec("/bin/sh", []string{"sh", "-c", script}, os.Environ())
	}
	fmt.Fprintln(os.Stderr, err)
	return 1
}

// A signal can interrupt the member while it waits for the filter's lock. If it then drops the listener, every later
// exec under the filter fails with ENOSYS. If it loses an answer, that exec waits for ever.
func TestSignalsDoNotEndTheExecFilter(t *testing.T) {
	pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.Close(pair[0])
	theirs := os.NewFile(uintptr(pair[1]), "launch")
	const shells, execs = 16, 1500
	cmd := exec.Command(os.Args[0], "__filtered-shell", fmt.Sprintf(
		`for w in $(seq %d); do (i=0; while [ $i -lt %d ]; do /bin/true || exit 1; i=$((i+1)); done) & p="$p $!"; done
		for q in $p; do wait $q || exit 1; done`, shells, execs))
	var stderr bytes.Buffer
	cmd.Stderr, cmd.ExtraFiles = &stderr, []*os.File{theirs}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	theirs.Close()
	listener, err := receiveFD(pair[0])
	if err != nil {
		cmd.Wait()
		if strings.Contains(stderr.String(), syscall.EBUSY.Error()) {
			t.Skip("this process already runs under an exec filter, and the kernel serves one per process tree")
		}
		t.Fatalf("no listener: %v, %s", err, stderr.String())
	}
	m := &member{cpus: 1, tally: tally{decisions: map[Reason]int{}}}
	s := &supervisor{m: m, inspections: make(chan struct{}, maxExecInspections)}
	watched := make(chan struct{})
	go func() { s.watch(listener, "root"); close(watched) }()
	var done atomic.Bool
	signalled := make(chan struct{})
	go func() {
		defer close(signalled)
		for !done.Load() {
			tasks, _ := os.ReadDir("/proc/self/task")
			for _, task := range tasks {
				tid, _ := strconv.Atoi(task.Name())
				syscall.Tgkill(os.Getpid(), tid, syscall.SIGURG)
			}
		}
	}()
	err = cmd.Wait()
	done.Store(true)
	<-signalled
	<-watched
	if err != nil {
		t.Fatalf("after %d of %d execs: %v\n%.300s", m.tally.decisions[ReasonNoRemoteSlot], shells*execs, err, stderr.String())
	}
}
