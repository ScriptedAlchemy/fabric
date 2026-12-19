package main

import (
	"fmt"
	"io"
	"os"
	"time"

	"golang.org/x/sys/unix"
)

func portConnected(fd int) (bool, error) {
	ports := []unix.PollFd{{Fd: int32(fd)}}
	for {
		_, err := unix.Poll(ports, 0)
		if err == unix.EINTR {
			continue
		}
		if err != nil {
			return false, err
		}
		state := ports[0].Revents
		if state&(unix.POLLERR|unix.POLLNVAL) != 0 {
			return false, fmt.Errorf("virtio port poll %#x", state)
		}
		return state&unix.POLLHUP == 0, nil
	}
}

// Linux virtio_console reports POLLHUP and reads as EOF until the host opens its end.
func awaitPortConnection(fd int, name string, deadline time.Time) error {
	for {
		connected, err := portConnected(fd)
		if err != nil || connected {
			return err
		}
		if !time.Now().Before(deadline) {
			return fmt.Errorf("host did not connect virtio port %s", name)
		}
		time.Sleep(time.Millisecond)
	}
}

// VZ can deliver an empty virtio buffer between 9P replies. An empty read
// alone must not tear down the bridge. Poll only on EOF and pin the fd
// during the check because cancellation can close the port concurrently.
type exportReader struct{ device *os.File }

func (r exportReader) Read(p []byte) (int, error) {
	for {
		n, err := r.device.Read(p)
		if n != 0 || err != io.EOF {
			return n, err
		}
		conn, err := r.device.SyscallConn()
		if err != nil {
			return 0, err
		}
		var connected bool
		var pollErr error
		if err := conn.Control(func(fd uintptr) {
			connected, pollErr = portConnected(int(fd))
		}); err != nil {
			return 0, err
		}
		if pollErr != nil {
			return 0, pollErr
		}
		if !connected {
			return 0, io.EOF
		}
	}
}
