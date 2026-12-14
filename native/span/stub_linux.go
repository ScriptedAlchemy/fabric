package main

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"path"
	"sync"
	"syscall"
)

// forwarded are the catchable signals a stub passes to its process.
var forwarded = []os.Signal{syscall.SIGHUP, syscall.SIGINT, syscall.SIGQUIT, syscall.SIGTERM,
	syscall.SIGUSR1, syscall.SIGUSR2, syscall.SIGALRM, syscall.SIGWINCH}

// runStub stands in for a process another member runs: it proxies output and signals,
// and ends the way that process ended.
func runStub() int {
	return runStubAt(stubSocket)
}

func runStubAt(address string) int {
	// A signal the process starts with ignored stays ignored, as it would for the real process.
	signals := make(chan os.Signal, 16)
	signal.Notify(signals, syscall.SIGPIPE)
	for _, sig := range forwarded {
		if !signal.Ignored(sig) {
			signal.Notify(signals, sig)
		}
	}
	c, err := net.Dial("unix", address)
	if err != nil {
		fmt.Fprintln(os.Stderr, "fabric-span: stub:", err)
		return 255
	}
	conn := c.(*net.UnixConn)
	defer conn.Close()
	toSupervisor := newOutbox[Frame]()
	go frameWriter(toSupervisor, conn)
	output := [3]*stubOutput{nil, newStubOutput(os.Stdout, toSupervisor.push), newStubOutput(os.Stderr, toSupervisor.push)}

	var self Spawn
	var ended *Exit
	err = frameReaderChecked(conn, func(f Frame) error {
		if ended != nil {
			return errors.New("received a frame after process exit")
		}
		switch v := f.(type) {
		case Spawn:
			self = v
			os.WriteFile("/proc/self/comm", []byte(truncate(path.Base(v.Path), 15)), 0)
			go func() {
				for sig := range signals {
					if sig != syscall.SIGPIPE {
						toSupervisor.push(Signal{ID: v.ID, Signal: int(sig.(syscall.Signal))})
					}
				}
			}()
		case Out:
			return output[v.FD].push(v)
		case Exit:
			if self.ID == "" || v.ID != self.ID || v.Error != nil && !v.NeverStarted {
				return errors.New("unconfirmed stub exit")
			}
			if v.Lost {
				dieBySignal(int(syscall.SIGKILL))
			}
			ended = &v
		}
		return nil
	})
	clean := err == nil && ended != nil
	for _, stream := range output[1:] {
		stream.finish(clean)
	}
	if clean {
		// Reaping the stub is observable by its parent. Preserve the established ordering:
		// output received before a clean Exit is delivered before that parent can reap the stub.
		for _, stream := range output[1:] {
			<-stream.done
		}
		return finish(self, *ended)
	}
	// A transport failure must not wait on either inherited descriptor, including
	// stderr. Returning ends the stub and drops any blocked descriptor writers.
	return 255
}

// Each descriptor has one writer and its own credit window. The receive loop never
// waits for a descriptor. `bytes` includes the batch already removed by the writer
// until it has been delivered, so decoding can never accumulate a second window.
type stubOutput struct {
	ready              sync.Cond
	pending            Out
	bytes              int
	finishing, stopped bool
	dest               io.Writer
	send               func(Frame)
	done               chan struct{}
}

func newStubOutput(dest io.Writer, send func(Frame)) *stubOutput {
	s := &stubOutput{dest: dest, send: send, done: make(chan struct{})}
	s.ready.L = &sync.Mutex{}
	go s.write()
	return s
}

func (s *stubOutput) push(frame Out) error {
	s.ready.L.Lock()
	defer s.ready.L.Unlock()
	if s.stopped || len(frame.Data) == 0 {
		return nil
	}
	if s.bytes+len(frame.Data) > initialCredit {
		return fmt.Errorf("stub fd %d exceeded its output credit", frame.FD)
	}
	s.bytes += len(frame.Data)
	if len(s.pending.Data) == 0 {
		s.pending = frame
	} else {
		// Copy adjacent fragments into a batch so a burst of tiny frames does
		// not reserve a queue node per byte of the credit window.
		s.pending.Data = append(s.pending.Data, frame.Data...)
	}
	s.ready.Signal()
	return nil
}

func (s *stubOutput) finish(drain bool) {
	s.ready.L.Lock()
	defer s.ready.L.Unlock()
	s.finishing = true
	if !drain {
		s.stopped = true
		s.pending = Out{}
	}
	s.ready.Signal()
}

func (s *stubOutput) write() {
	defer close(s.done)
	for {
		s.ready.L.Lock()
		for len(s.pending.Data) == 0 && !s.finishing {
			s.ready.Wait()
		}
		frame := s.pending
		s.pending = Out{}
		s.ready.L.Unlock()
		if len(frame.Data) == 0 {
			return
		}
		n, err := s.dest.Write(frame.Data)
		failed := err != nil || n != len(frame.Data)
		s.ready.L.Lock()
		s.bytes -= len(frame.Data)
		if s.stopped {
			s.ready.L.Unlock()
			return
		}
		if failed {
			s.stopped = true
			s.pending = Out{}
		}
		outputReply(frame, n, failed, s.send)
		s.ready.L.Unlock()
		if failed {
			return
		}
	}
}

// Credit only the bytes the destination accepted. A terminal write failure closes
// this route; a later frame must not keep sending into the failed destination.
func outputReply(frame Out, n int, failed bool, send func(Frame)) {
	if n > 0 {
		send(Credit{ID: frame.ID, FD: frame.FD, Bytes: int64(n)})
	}
	if failed {
		send(Closed{ID: frame.ID, FD: frame.FD})
	}
}

func truncate(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

// finish ends the stub as its process ended. A process that never started on the other member runs here instead.
func finish(self Spawn, e Exit) int {
	switch {
	case e.Status != nil:
		return *e.Status
	case e.Signal != nil:
		dieBySignal(*e.Signal)
	}
	if !e.NeverStarted || self.Path == "" {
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
