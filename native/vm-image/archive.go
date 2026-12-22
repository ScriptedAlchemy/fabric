// archive writes a deterministic newc initramfs without host cpio or GNU tar.
package main

import (
	"bufio"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

var inode uint32

// Linux opens /dev/console before starting init. Go opens /dev/null for any
// missing standard descriptors if the virtio console is still registering.
// They are written here because a build without privileges cannot create them.
var devices = []struct {
	name               string
	mode, major, minor uint64
}{
	{"dev/console", 0020600, 5, 1},
	{"dev/null", 0020666, 1, 3},
}

func field(out io.Writer, value uint64) {
	fmt.Fprintf(out, "%08x", value)
}

func padding(out io.Writer, count int) {
	_, _ = out.Write(make([]byte, (4-count%4)%4))
}

func entry(out io.Writer, name string, mode, major, minor uint64, data []byte) {
	inode++
	_, _ = io.WriteString(out, "070701")
	for _, value := range []uint64{uint64(inode), mode, 0, 0, 1, 0, uint64(len(data)), 0, 0, major, minor, uint64(len(name) + 1), 0} {
		field(out, value)
	}
	_, _ = io.WriteString(out, name+"\x00")
	padding(out, 110+len(name)+1)
	_, _ = out.Write(data)
	padding(out, len(data))
}

func mode(info fs.FileInfo) uint64 {
	mode := uint64(info.Mode().Perm())
	switch {
	case info.IsDir():
		mode |= 0040000
		if info.Mode()&os.ModeSticky != 0 {
			mode |= syscall.S_ISVTX
		}
	case info.Mode()&os.ModeSymlink != 0:
		mode |= 0120000
	default:
		mode |= 0100000
	}
	return mode
}

func archive(root string, destination *os.File) error {
	out := bufio.NewWriter(destination)
	if err := filepath.WalkDir(root, func(path string, entryInfo fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		name = filepath.ToSlash(name)
		info, err := entryInfo.Info()
		if err != nil {
			return err
		}
		var data []byte
		if entryInfo.Type()&os.ModeSymlink != 0 {
			target, err := os.Readlink(path)
			if err != nil {
				return err
			}
			data = []byte(target)
		} else if info.Mode().IsRegular() {
			data, err = os.ReadFile(path)
			if err != nil {
				return err
			}
		}
		if name != "." {
			entry(out, name, mode(info), 0, 0, data)
		}
		if name == "dev" {
			for _, device := range devices {
				entry(out, device.name, device.mode, device.major, device.minor, nil)
			}
		}
		return nil
	}); err != nil {
		return err
	}
	info, err := os.Stat(root)
	if err != nil {
		return err
	}
	entry(out, "TRAILER!!!", mode(info), 0, 0, nil)
	return out.Flush()
}

func main() {
	if len(os.Args) != 3 || strings.TrimSpace(os.Args[1]) == "" {
		panic("usage: archive ROOT OUTPUT")
	}
	root, err := filepath.Abs(os.Args[1])
	if err != nil {
		panic(err)
	}
	output, err := os.Create(os.Args[2])
	if err != nil {
		panic(err)
	}
	if err := archive(root, output); err != nil {
		panic(err)
	}
	if err := output.Close(); err != nil {
		panic(err)
	}
}
