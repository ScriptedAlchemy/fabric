package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestDevTerminal(t *testing.T) {
	if _, err := os.Stat("/dev/ptmx"); os.IsNotExist(err) {
		t.Skip("needs devpts")
	}
	t.Setenv("PATH", "/custom-oci-bin:/usr/bin:/bin")
	input, send := io.Pipe()
	defer send.Close()
	output, pty := io.Pipe()
	defer output.Close()
	requests, control := io.Pipe()
	records := &terminalRecords{out: control}
	dev, err := openDevTerminal(records)
	if err != nil {
		t.Fatal(err)
	}
	defer dev.close()
	defer requests.Close()
	help := filepath.Join(dev.dir, "fabric")
	if target, err := os.Readlink(help); err != nil || target != "/run/fabric-span/agent" {
		t.Fatalf("guest helper target %q, %v", target, err)
	}
	if _, decision, line := decideExec(t, pinningOrigin("other"), help, "FABRIC_SPAN=remote"); decision != (Decision{Local, ReasonAgent}) || line != "" {
		t.Fatalf("helper placement %v %q", decision, line)
	}
	// Exercise argv[0] dispatch with this test binary in place of the guest image agent.
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(help); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(self, help); err != nil {
		t.Fatal(err)
	}
	status := make(chan int, 1)
	go func() {
		code, err := terminal([]string{"17", "43", "xterm", "/bin/sh", "-i"}, input, pty, records, dev)
		pty.CloseWithError(err)
		status <- code
	}()
	var observed bytes.Buffer
	readDone := make(chan error, 1)
	outputLines := make(chan string)
	stopReading := make(chan struct{})
	defer close(stopReading)
	go func() {
		reader := bufio.NewReader(output)
		defer close(outputLines)
		for {
			line, err := reader.ReadString('\n')
			if len(line) != 0 {
				select {
				case outputLines <- line:
				case <-stopReading:
					return
				}
			}
			if err != nil {
				readDone <- err
				return
			}
		}
	}()
	lineReader := bufio.NewReader(requests)
	readRequest := func() devTerminalRequest {
		t.Helper()
		line, err := lineReader.ReadBytes('\n')
		if err != nil {
			t.Fatal(err)
		}
		var request devTerminalRequest
		if len(line) > 65536 || line[0] != 0x1e || json.Unmarshal(line[1:], &request) != nil || request.ID == 0 {
			t.Fatalf("invalid request %q", line)
		}
		return request
	}
	frame := func(kind byte, data []byte) {
		t.Helper()
		var header [5]byte
		header[0] = kind
		binary.BigEndian.PutUint32(header[1:], uint32(len(data)))
		if _, err := send.Write(append(header[:], data...)); err != nil {
			t.Fatal(err)
		}
	}
	shell := func(script string) { frame(1, []byte(script)) }
	reply := func(kind byte, id uint32, data []byte) {
		frame(kind, append(binary.BigEndian.AppendUint32(nil, id), data...))
	}
	awaitOutput := func(marker string) {
		t.Helper()
		for line := range outputLines {
			observed.WriteString(line)
			if strings.Contains(line, marker) {
				return
			}
		}
		t.Fatalf("waiting for %q after terminal returned %v, output %q", marker, <-readDone, observed.Bytes())
	}

	shell("printf 'terminal-path=%s\\n' \"$PATH\"; printf 'terminal-stderr\\036\\n' >&2\n")
	awaitOutput("terminal-path=" + dev.dir + ":/custom-oci-bin:/usr/bin:/bin")
	awaitOutput("terminal-stderr\x1e")
	shell("fabric on arm host=linux -- printf '%s' 'x ; y' ''; printf 'first-status=%s\\n' \"$?\"\n")
	first := readRequest()
	if !slices.Equal(first.Terms, []string{"arm", "host=linux"}) || !slices.Equal(first.Argv, []string{"printf", "%s", "x ; y", ""}) {
		t.Fatalf("received %+v", first)
	}
	busy := exec.Command(help, "on", "native", "--", "true")
	busy.Env = append(os.Environ(), dev.environment()...)
	if output, err := busy.CombinedOutput(); err == nil || !bytes.Contains(output, []byte("another fabric on check is running")) {
		t.Fatalf("competing client returned %v, output %q", err, output)
	}
	reply(3, first.ID, []byte("check-out\n"))
	reply(4, first.ID, []byte("check-err\n"))
	reply(5, first.ID, []byte{37})
	awaitOutput("first-status=37")
	if !bytes.Contains(observed.Bytes(), []byte("check-out\r\ncheck-err\r\n")) {
		t.Fatalf("missing check output: %q", observed.Bytes())
	}

	shell("fabric on native -- sleep 60\n")
	second := readRequest()
	// Ctrl-C from the caller's raw PTY input disconnects the actual foreground guest helper.
	shell("\x03")
	if cancelled := readRequest(); !cancelled.Cancel || cancelled.ID != second.ID {
		t.Fatalf("cancellation %+v for request %d", cancelled, second.ID)
	}
	shell("fabric on native -- true; printf 'third-status=%s\\n' \"$?\"\n")
	third := readRequest()
	if !(first.ID < second.ID && second.ID < third.ID) {
		t.Fatalf("IDs were reused: %d %d %d", first.ID, second.ID, third.ID)
	}
	reply(3, second.ID, []byte("STALE-OUTPUT\n"))
	reply(5, second.ID, []byte{88})
	reply(5, third.ID, []byte{0})
	awaitOutput("third-status=0")
	shell("fabric on -- true; printf 'invalid-status=%s\\n' \"$?\"\n")
	awaitOutput("invalid-status=2")
	oversized := exec.Command(help, "on", "native", "--", "true", strings.Repeat("\x1e", 12000))
	oversized.Env = append(os.Environ(), dev.environment()...)
	if output, err := oversized.CombinedOutput(); err == nil || !bytes.Contains(output, []byte("request exceeds 64 KiB")) {
		t.Fatalf("oversized request returned %v, output %q", err, output)
	}
	resize := []byte{2, 0, 28, 0, 80}
	if _, err := send.Write(resize); err != nil {
		t.Fatal(err)
	}
	shell("stty size; exit\n")
	awaitOutput("28 80")
	for line := range outputLines {
		observed.WriteString(line)
	}
	if err := <-readDone; err != io.EOF {
		t.Fatal(err)
	}
	if code := <-status; code != 0 || bytes.Contains(observed.Bytes(), []byte("STALE-OUTPUT")) {
		t.Fatalf("terminal returned %d, output %q", code, observed.Bytes())
	}
}

func TestDevTerminalRejectsMalformedReply(t *testing.T) {
	for _, b := range [][]byte{
		{3, 0, 0, 0, 4},
		{4, 0, 1, 0, 1},
		{5, 0, 0, 0, 6},
		{5, 0, 0, 0, 5},
		{5, 0, 0, 0, 5, 0, 0, 0, 0, 1},
	} {
		if err := terminalInput(bytes.NewReader(b), nil, &devTerminal{}, nil); err == nil || err == io.EOF {
			t.Errorf("accepted malformed reply %v", b)
		}
	}
	if err := terminalInput(bytes.NewReader([]byte{5, 0, 0, 0, 5, 0, 0, 0, 1, 0}), nil, nil, nil); err == nil || err == io.EOF {
		t.Errorf("ordinary terminal accepted a check reply: %v", err)
	}
}

func TestDevTerminalRemoteEnvironment(t *testing.T) {
	t.Setenv("PATH", "/usr/bin:/bin")
	dev, err := openDevTerminal(io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	defer dev.close()
	env := append(dev.environment(), "FABRIC_SPAN_TARGET=beta")
	if !slices.Equal(remoteTerminalEnv(env), []string{"PATH=/usr/bin:/bin", "FABRIC_SPAN_TARGET=beta"}) {
		t.Fatal("terminal helper blocked ordinary remote execution")
	}
	if !mentionsPath("/dev/shm", "/", "/bin/cat", nil, remoteTerminalEnv(append(env, "CACHE=/dev/shm/x"))) {
		t.Fatal("lost a user-supplied local path")
	}
}
