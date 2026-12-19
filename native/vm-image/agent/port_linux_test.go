package main

import (
	"io"
	"os"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestPortConnectionRejectsHangup(t *testing.T) {
	pair, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(pair[0])
	connected := awaitPortConnection(pair[0], "export", time.Time{})
	if err := unix.Close(pair[1]); err != nil {
		t.Fatal(err)
	}
	if connected != nil {
		t.Fatalf("rejected a connected port: %v", connected)
	}
	if err := awaitPortConnection(pair[0], "export", time.Time{}); err == nil {
		t.Fatal("accepted POLLHUP as an open export port")
	}
}

func TestExportReaderSkipsEmptyBuffersUntilHangup(t *testing.T) {
	pair, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_SEQPACKET|unix.SOCK_CLOEXEC|unix.SOCK_NONBLOCK, 0)
	if err != nil {
		t.Fatal(err)
	}
	device := os.NewFile(uintptr(pair[0]), "export")
	defer device.Close()
	peer := os.NewFile(uintptr(pair[1]), "peer")
	defer peer.Close()
	for _, packet := range []string{"", "", "reply"} {
		if err := unix.Sendmsg(pair[1], []byte(packet), nil, nil, 0); err != nil {
			t.Fatal(err)
		}
	}
	reader := exportReader{device}
	buf := make([]byte, 16)
	if n, err := reader.Read(buf); err != nil || string(buf[:n]) != "reply" {
		t.Fatalf("read %q, %v", buf[:n], err)
	}
	if err := peer.Close(); err != nil {
		t.Fatal(err)
	}
	if n, err := reader.Read(buf); n != 0 || err != io.EOF {
		t.Fatalf("hangup returned %d, %v", n, err)
	}
}
