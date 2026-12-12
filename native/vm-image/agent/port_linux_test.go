package main

import (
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
