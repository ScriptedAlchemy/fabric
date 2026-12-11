// mapwrite FILE TEXT writes TEXT at the start of FILE through a shared
// writable mapping, as the kernel build's relacheck maps an object file.
package main

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

func main() {
	if len(os.Args) != 3 && len(os.Args) != 4 {
		fmt.Fprintln(os.Stderr, "usage: mapwrite FILE TEXT [APPEND]")
		os.Exit(2)
	}
	if err := mapWrite(os.Args[1], os.Args[2], os.Args[3:]); err != nil {
		fmt.Fprintln(os.Stderr, "mapwrite:", err)
		os.Exit(1)
	}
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
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if info.Size() < int64(len(text)) {
		return fmt.Errorf("%s is shorter than the text", path)
	}
	mapped, err := syscall.Mmap(int(file.Fd()), 0, len(text), syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_SHARED)
	if err != nil {
		return fmt.Errorf("mmap %s: %w", path, err)
	}
	copy(mapped, text)
	if err := syscall.Munmap(mapped); err != nil {
		return err
	}
	if len(appendText) != 0 {
		_, err := file.WriteString(appendText[0])
		return errors.Join(err, file.Sync())
	}
	return nil
}
