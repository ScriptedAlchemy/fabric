// Command lockproof checks POSIX record locks through a 9P export.
package main

import (
	"errors"
	"fmt"
	"os"
	"syscall"
	"time"
)

func main() {
	if len(os.Args) != 3 {
		panic("usage: lockproof hold|contend|acquire|readonly PATH")
	}
	flags := os.O_RDWR
	if os.Args[1] == "readonly" {
		flags = os.O_RDONLY
	}
	f, err := os.OpenFile(os.Args[2], flags, 0)
	if err != nil {
		panic(err)
	}
	defer f.Close()
	lock := syscall.Flock_t{Type: syscall.F_WRLCK}
	switch os.Args[1] {
	case "hold":
		if err := syscall.FcntlFlock(f.Fd(), syscall.F_SETLK, &lock); err != nil {
			panic(err)
		}
		fmt.Println("LOCKED", os.Getpid())
		for {
			time.Sleep(time.Hour)
		}
	case "contend":
		query := lock
		if err := syscall.FcntlFlock(f.Fd(), syscall.F_GETLK, &query); err != nil {
			panic(err)
		}
		if query.Type != syscall.F_WRLCK {
			panic("F_GETLK did not report the remote write lock")
		}
		err := syscall.FcntlFlock(f.Fd(), syscall.F_SETLK, &lock)
		if !errors.Is(err, syscall.EACCES) && !errors.Is(err, syscall.EAGAIN) {
			panic(fmt.Sprintf("expected a conflicting lock, got %v", err))
		}
		fmt.Println("CONTENDED")
	case "readonly":
		if err := syscall.FcntlFlock(f.Fd(), syscall.F_SETLK, &lock); !errors.Is(err, syscall.EBADF) && !errors.Is(err, syscall.EROFS) {
			panic(fmt.Sprintf("expected a read-only write lock refusal, got %v", err))
		}
	case "acquire":
		if err := syscall.FcntlFlock(f.Fd(), syscall.F_SETLKW, &lock); err != nil {
			panic(err)
		}
		fmt.Println("ACQUIRED")
	default:
		panic("unknown lockproof command")
	}
}
