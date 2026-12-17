package main

import (
	"bytes"
	"encoding/binary"
	"io"
	"os"
	"strings"
	"testing"
)

func TestTerminal(t *testing.T) {
	if _, err := os.Stat("/dev/ptmx"); os.IsNotExist(err) {
		t.Skip("needs devpts")
	}
	in, input := io.Pipe()
	defer input.Close()
	out, output := io.Pipe()
	defer out.Close()
	exited := make(chan int, 1)
	go func() {
		code, err := terminal([]string{"17", "43", "xterm", "/bin/sh", "-ec",
			"test -t 0; test -t 1; test -t 2; stty size; read answer; stty size; trap 'exit 23' INT; printf 'got %s %s\\n' \"$answer\" \"$TERM\"; read next || :",
		}, in, output, &terminalRecords{out: io.Discard}, nil)
		output.CloseWithError(err)
		exited <- code
	}()
	var observed bytes.Buffer
	buf := make([]byte, 128)
	waitFor := func(text string) {
		t.Helper()
		for !strings.Contains(observed.String(), text) {
			n, err := out.Read(buf)
			if err != nil {
				t.Fatalf("waiting for %q: %v, received %q", text, err, observed.Bytes())
			}
			observed.Write(buf[:n])
		}
	}
	waitFor("17 43")
	var resize [5]byte
	resize[0] = 2
	binary.BigEndian.PutUint16(resize[1:], 28)
	binary.BigEndian.PutUint16(resize[3:], 80)
	if _, err := input.Write(resize[:]); err != nil {
		t.Fatal(err)
	}
	if _, err := input.Write([]byte{1, 0, 0, 0, 4, 'y', 'e', 's', '\n'}); err != nil {
		t.Fatal(err)
	}
	waitFor("got yes xterm")
	// The guest terminal driver delivers Ctrl-C to the foreground process group.
	if _, err := input.Write([]byte{1, 0, 0, 0, 1, 3}); err != nil {
		t.Fatal(err)
	}
	tail, err := io.ReadAll(out)
	if err != nil {
		t.Fatal(err)
	}
	observed.Write(tail)
	if code := <-exited; !strings.Contains(observed.String(), "28 80") || code != 23 {
		t.Fatalf("guest terminal exited %d with output %q", code, observed.Bytes())
	}
}

func TestInvalidTerminalInput(t *testing.T) {
	master, err := os.CreateTemp(t.TempDir(), "terminal")
	if err != nil {
		t.Fatal(err)
	}
	defer master.Close()
	for _, frame := range [][]byte{
		{0, 0, 0, 0, 0},
		{1, 0, 0, 0, 0},
		{1, 0, 1, 0, 1},
		{1, 0, 0, 0, 2, 'a'},
		{2, 0, 0, 0, 80},
		{2, 0, 24, 0, 0},
	} {
		if err := terminalInput(bytes.NewReader(frame), master, nil, newTerminalForwards(&terminalRecords{out: io.Discard})); err == nil || err == io.EOF {
			t.Errorf("accepted malformed terminal input %v", frame)
		}
	}
	if offset, err := master.Seek(0, io.SeekCurrent); err != nil || offset != 0 {
		t.Fatalf("malformed frame wrote terminal input, offset %d, err %v", offset, err)
	}
}
