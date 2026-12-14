package main

import (
	"bytes"
	"fmt"
	"net"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"syscall"
	"testing"
)

type outputWriter struct {
	n   int
	err error
}

func (w outputWriter) Write([]byte) (int, error) { return w.n, w.err }

func TestStubCreditsOnlyDeliveredOutput(t *testing.T) {
	frame := Out{ID: "worker", FD: 2, Data: []byte("abc")}
	credit := func(n int64) Frame { return Credit{ID: frame.ID, FD: frame.FD, Bytes: n} }
	closeFrame := Closed{ID: frame.ID, FD: frame.FD}
	for _, tc := range []struct {
		name   string
		writer outputWriter
		closed bool
		frames []Frame
	}{
		{"complete", outputWriter{3, nil}, false, []Frame{credit(3)}},
		{"broken pipe", outputWriter{0, syscall.EPIPE}, true, []Frame{closeFrame}},
		{"partial failure", outputWriter{2, syscall.ENOSPC}, true, []Frame{credit(2), closeFrame}},
		{"short write", outputWriter{1, nil}, true, []Frame{credit(1), closeFrame}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var sent []Frame
			stream := newStubOutput(tc.writer, func(frame Frame) { sent = append(sent, frame) })
			if err := stream.push(frame); err != nil {
				t.Fatal(err)
			}
			stream.finish(true)
			<-stream.done
			if stream.stopped != tc.closed || !reflect.DeepEqual(sent, tc.frames) {
				t.Fatalf("closed=%v sent=%#v; want closed=%v frames=%#v", stream.stopped, sent, tc.closed, tc.frames)
			}
		})
	}
}

type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(b []byte) (int, error) { return f(b) }

func TestStubOutputKeepsStderrAndFrameReaderMovingWhileStdoutBlocks(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var received bytes.Buffer
	writes := 0
	released := false
	stdout := newStubOutput(writerFunc(func(b []byte) (int, error) {
		if writes == 0 {
			close(started)
			<-release
		}
		writes++
		return received.Write(b)
	}), func(Frame) {})
	defer func() {
		stdout.finish(false)
		<-stdout.done
	}()
	defer func() {
		if !released {
			close(release)
		}
	}()
	var errOutput bytes.Buffer
	stderr := newStubOutput(&errOutput, func(Frame) {})
	defer stderr.finish(false)
	if err := stdout.push(Out{ID: "worker", FD: 1, Data: []byte("held")}); err != nil {
		t.Fatal(err)
	}
	<-started
	for remaining := initialCredit - len("held"); remaining > 0; {
		n := min(maxData, remaining)
		if err := stdout.push(Out{ID: "worker", FD: 1, Data: bytes.Repeat([]byte("x"), n)}); err != nil {
			t.Fatal(err)
		}
		remaining -= n
	}
	if err := stdout.push(Out{ID: "worker", FD: 1, Data: []byte("!")}); err == nil {
		t.Fatal("stdout must count its in-flight write against the credit window")
	}
	status := 0
	following := wireFrames(t, Out{ID: wireProcessID, FD: 2, Data: []byte("ready")},
		Exit{ID: wireProcessID, Status: &status})

	exitSeen := false
	if err := frameReaderChecked(bytes.NewReader(following), func(f Frame) error {
		switch v := f.(type) {
		case Out:
			return stderr.push(v)
		case Exit:
			exitSeen = true
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	stderr.finish(true)
	<-stderr.done
	select {
	case <-stdout.done:
		t.Fatal("stdout must still be blocked")
	default:
	}
	if !exitSeen || errOutput.String() != "ready" {
		t.Fatal("stderr or exit did not arrive while stdout blocked")
	}
	stdout.finish(true)
	close(release)
	released = true
	<-stdout.done
	want := "held" + strings.Repeat("x", initialCredit-len("held"))
	if received.String() != want {
		t.Fatalf("stdout order or coverage changed: got %d bytes", received.Len())
	}
}

func TestStubAbandonsQueuedOutputOnTransportFailure(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var received bytes.Buffer
	var sent []Frame
	stream := newStubOutput(writerFunc(func(b []byte) (int, error) {
		if received.Len() == 0 {
			close(started)
			<-release
		}
		return received.Write(b)
	}), func(f Frame) { sent = append(sent, f) })
	defer func() {
		close(release)
		<-stream.done
		if received.String() != "started" || len(sent) != 0 {
			t.Fatalf("transport failure flushed queued bytes or credits: output %q, frames %v", received.String(), sent)
		}
	}()
	if err := stream.push(Out{ID: "worker", FD: 1, Data: []byte("started")}); err != nil {
		t.Fatal(err)
	}
	<-started
	if err := stream.push(Out{ID: "worker", FD: 1, Data: []byte("queued")}); err != nil {
		t.Fatal(err)
	}
	stream.finish(false)
}

func TestGoStubTerminal(t *testing.T) {
	if address := os.Getenv("FABRIC_TEST_STUB_SOCKET"); address != "" {
		os.Exit(runStubAt(address))
	}
	problem := "unknown submission"
	kill := int(syscall.SIGKILL)
	for _, trial := range []struct {
		name string
		exit Exit
		want int
	}{
		{"uncertain", Exit{Error: &problem}, 255},
		{"refused", Exit{Error: &problem, NeverStarted: true}, 0},
		{"lost", Exit{Signal: &kill, Lost: true}, -1},
	} {
		t.Run(trial.name, func(t *testing.T) {
			address := fmt.Sprintf("@fabric-span-test-%d-%s", os.Getpid(), trial.name)
			listener, err := net.Listen("unix", address)
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestGoStubTerminal$")
			cmd.Env = append(os.Environ(), "FABRIC_TEST_STUB_SOCKET="+address)
			r, w, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			defer r.Close()
			defer w.Close()
			cmd.Stdout = w
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			defer cmd.Process.Kill()
			conn, err := listener.Accept()
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			const id = "00000000-0000-0000-0000-000000000001"
			frames := newOutbox[Frame]()
			frames.push(Spawn{ID: id, Root: "00000000-0000-0000-0000-000000000002", Path: "/bin/true", Argv: []string{"true"}, Env: []string{}, Cwd: "/", Stdin: StdinNull})
			if trial.exit.Lost {
				for range initialCredit / maxData {
					frames.push(Out{ID: id, FD: 1, Data: make([]byte, maxData)})
				}
			}
			trial.exit.ID = id
			frames.push(trial.exit)
			frames.close()
			if err := frameWriter(frames, conn); err != nil {
				t.Fatal(err)
			}
			if err := conn.(*net.UnixConn).CloseWrite(); err != nil {
				t.Fatal(err)
			}
			err = cmd.Wait()
			if cmd.ProcessState.ExitCode() != trial.want || trial.exit.Lost && cmd.ProcessState.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
				t.Fatalf("stub exit %v, want %d: %v", cmd.ProcessState, trial.want, err)
			}
		})
	}
}
