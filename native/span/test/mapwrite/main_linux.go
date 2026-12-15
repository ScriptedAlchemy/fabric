package main

import (
	"errors"
	"fmt"
	"os"
	"syscall"
	"time"
)

const page = 4096

func main() {
	args := os.Args[1:]
	var err error
	switch {
	case len(args) >= 3 && len(args) <= 4 && args[0] == "write":
		err = mapWrite(args[1], args[2], args[3:])
	case len(args) == 2 && args[0] == "try":
		err = try(args[1])
	case len(args) >= 3 && len(args) <= 4 && args[0] == "hold" && (len(args) == 3 || args[3] == "ro" || args[3] == "fork"):
		err = hold(args[1], args[2], args[3:])
	case len(args) == 3 && args[0] == "relay":
		err = relay(args[1], args[2])
	default:
		fmt.Fprintln(os.Stderr, "usage: mapwrite write FILE TEXT [APPEND] | try FILE | hold FILE STOP [ro|fork] | relay FILE GO")
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "mapwrite:", err)
		os.Exit(1)
	}
}

func mapped(file *os.File, protection int) ([]byte, string, error) {
	info, err := file.Stat()
	if err != nil {
		return nil, "", err
	}
	if info.Size() == 0 {
		return nil, "", fmt.Errorf("%s is empty", file.Name())
	}
	size := min(int(info.Size()), page)
	mapping, err := syscall.Mmap(int(file.Fd()), 0, size, protection, syscall.MAP_SHARED)
	if err != nil {
		return nil, "", err
	}
	return mapping, printable(mapping[:min(size, 8)]), nil
}

func printable(bytes []byte) string {
	text := make([]byte, len(bytes))
	for i, b := range bytes {
		if b < 0x21 || b > 0x7e {
			b = '.'
		}
		text[i] = b
	}
	return string(text)
}

func mapWrite(path, text string, appendText []string) error {
	flags := os.O_RDWR
	if len(appendText) != 0 {
		flags |= os.O_APPEND
	}
	file, err := os.OpenFile(path, flags, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	mapping, _, err := mapped(file, syscall.PROT_READ|syscall.PROT_WRITE)
	if err != nil {
		return fmt.Errorf("mmap %s: %w", path, err)
	}
	if len(mapping) < len(text) {
		return fmt.Errorf("%s is shorter than the text", path)
	}
	copy(mapping, text)
	if err := syscall.Munmap(mapping); err != nil {
		return err
	}
	if len(appendText) != 0 {
		_, err := file.WriteString(appendText[0])
		return errors.Join(err, file.Sync())
	}
	return nil
}

func try(path string) error {
	file, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	_, held, err := mapped(file, syscall.PROT_READ|syscall.PROT_WRITE)
	var errno syscall.Errno
	switch {
	case err == nil:
		fmt.Println("MAPPED", held)
	case errors.Is(err, syscall.EAGAIN):
		fmt.Println("REFUSED EAGAIN")
	case errors.As(err, &errno):
		fmt.Printf("REFUSED errno %d\n", int(errno))
	default:
		return err
	}
	return nil
}

func exists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

func hold(path, stop string, mode []string) error {
	file, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	protection := syscall.PROT_READ | syscall.PROT_WRITE
	if len(mode) == 1 && mode[0] == "ro" {
		protection = syscall.PROT_READ
	}
	_, held, err := mapped(file, protection)
	if err != nil {
		return fmt.Errorf("mmap %s: %w", path, err)
	}
	pid := os.Getpid()
	if len(mode) == 1 && mode[0] == "fork" {
		// After a raw clone the child must not enter the Go runtime: it sleeps in the kernel until it is killed.
		child, _, errno := syscall.RawSyscall6(syscall.SYS_CLONE, uintptr(syscall.SIGCHLD), 0, 0, 0, 0, 0)
		if errno != 0 {
			return errno
		}
		if child == 0 {
			for {
				syscall.RawSyscall6(syscall.SYS_PPOLL, 0, 0, 0, 0, 0, 0)
			}
		}
		fmt.Println("MAPPED", child, held)
		return nil
	}
	fmt.Println("MAPPED", pid, held)
	for !exists(stop) {
		time.Sleep(20 * time.Millisecond)
	}
	return nil
}

func relay(path, signal string) error {
	later, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	reader, err := os.Open(path)
	if err != nil {
		return err
	}
	view, held, err := mapped(reader, syscall.PROT_READ)
	if err != nil {
		return fmt.Errorf("mmap %s read-only: %w", path, err)
	}
	fmt.Println("WAITING", held)
	for !exists(signal) {
		time.Sleep(20 * time.Millisecond)
	}
	_, fresh, err := mapped(later, syscall.PROT_READ|syscall.PROT_WRITE)
	if err != nil {
		return fmt.Errorf("mmap %s: %w", path, err)
	}
	fmt.Println("SECOND", fresh)
	fmt.Println("VIEW", printable(view[:len(held)]))
	return nil
}
