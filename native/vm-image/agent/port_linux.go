package main

import (
	"fmt"
	"time"

	"golang.org/x/sys/unix"
)

// Linux virtio_console reports POLLHUP and reads as EOF until the host opens its end.
func awaitPortConnection(fd int, name string, deadline time.Time) error {
	ports := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLOUT}}
	for {
		_, err := unix.Poll(ports, 0)
		if err != nil && err != unix.EINTR {
			return err
		}
		if err == nil {
			state := ports[0].Revents
			if state&(unix.POLLERR|unix.POLLNVAL) != 0 {
				return fmt.Errorf("virtio port %s failed before connection: poll %#x", name, state)
			}
			if state&unix.POLLHUP == 0 {
				return nil
			}
		}
		if !time.Now().Before(deadline) {
			return fmt.Errorf("host did not connect virtio port %s", name)
		}
		time.Sleep(time.Millisecond)
	}
}
