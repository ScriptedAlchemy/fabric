package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"os/signal"
	"path"
	"syscall"
)

// forwarded are the catchable signals a stub passes to its process.
var forwarded = []os.Signal{syscall.SIGHUP, syscall.SIGINT, syscall.SIGQUIT, syscall.SIGTERM,
	syscall.SIGUSR1, syscall.SIGUSR2, syscall.SIGALRM, syscall.SIGWINCH}

// runStub stands in for a process another member runs: it proxies fds 0, 1 and 2 and signals,
// and ends the way that process ended.
func runStub() int {
	// A signal the process starts with ignored stays ignored, as it would for the real process.
	signals := make(chan os.Signal, 16)
	signal.Notify(signals, syscall.SIGPIPE)
	for _, sig := range forwarded {
		if !signal.Ignored(sig) {
			signal.Notify(signals, sig)
		}
	}
	c, err := net.Dial("unix", stubSocket)
	if err != nil {
		fmt.Fprintln(os.Stderr, "fabric-span: stub:", err)
		return 255
	}
	conn := c.(*net.UnixConn)
	toSupervisor := newOutbox[Frame]()
	go frameWriter(toSupervisor, conn)

	var self Spawn
	ended := make(chan Exit, 1)
	var closed [3]bool
	stdin := newAllowance()
	err = frameReader(conn, func(f Frame) {
		switch v := f.(type) {
		case Spawn:
			self = v
			os.WriteFile("/proc/self/comm", []byte(truncate(path.Base(v.Path), 15)), 0)
			go forwardStdin(toSupervisor, v.ID, stdin)
			go func() {
				for sig := range signals {
					if sig != syscall.SIGPIPE {
						toSupervisor.push(Signal{ID: v.ID, Signal: int(sig.(syscall.Signal))})
					}
				}
			}()
		case Out:
			if closed[v.FD] {
				return
			}
			out := os.Stdout
			if v.FD == 2 {
				out = os.Stderr
			}
			if _, err := out.Write(v.Data); errors.Is(err, syscall.EPIPE) {
				// The reader is gone: the real process's next write to this descriptor must fail too.
				closed[v.FD] = true
				toSupervisor.push(Closed{ID: v.ID, FD: v.FD})
			} else if len(v.Data) > 0 {
				// The bytes have left: the other member may send as many more.
				toSupervisor.push(Credit{ID: v.ID, FD: v.FD, Bytes: int64(len(v.Data))})
			}
		case Credit:
			stdin.grant(v.Bytes)
		case Exit:
			select {
			case ended <- v:
			default:
			}
		}
	})
	select {
	case e := <-ended:
		return finish(self, e)
	default:
	}
	if err == nil {
		err = errors.New("the supervisor closed the connection")
	}
	fmt.Fprintln(os.Stderr, "fabric-span: stub:", err)
	return 255
}

func truncate(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

// forwardStdin sends fd 0 as in frames, reading only as much as the process's member has granted.
func forwardStdin(to *outbox[Frame], id string, allow *allowance) {
	for {
		n := allow.wait(32 << 10)
		if n == 0 {
			return
		}
		buf := make([]byte, n)
		n, err := syscall.Read(0, buf)
		if err == syscall.EINTR {
			continue
		}
		if err == syscall.EAGAIN {
			// fd 0 is non-blocking, as an event loop that shared it may have left it: wait until it has input.
			pollIn(0)
			continue
		}
		if n <= 0 || err != nil {
			to.push(InEnd{ID: id})
			return
		}
		allow.spend(n)
		to.push(In{ID: id, Data: buf[:n]})
	}
}

// finish ends the stub as its process ended. A process that never started on the other member runs here instead.
func finish(self Spawn, e Exit) int {
	switch {
	case e.Status != nil:
		return *e.Status
	case e.Signal != nil:
		dieBySignal(*e.Signal)
	}
	if self.Path == "" {
		fmt.Fprintln(os.Stderr, "fabric-span: stub:", *e.Error)
		return 255
	}
	signal.Reset()
	err := syscall.Exec(self.Path, self.Argv, self.Env)
	fmt.Fprintf(os.Stderr, "fabric-span: %s: %v\n", self.Path, err)
	// The caller's exec has already succeeded, so its error can only be an exit status, the one a shell gives.
	if err == syscall.ENOENT {
		return 127
	}
	return 126
}
