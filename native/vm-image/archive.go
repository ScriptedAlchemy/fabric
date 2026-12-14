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

func field(out io.Writer, value uint64) {
	fmt.Fprintf(out, "%08x", value)
}

func padding(out io.Writer, count int) {
	_, _ = out.Write(make([]byte, (4-count%4)%4))
}

func entry(out io.Writer, name string, info fs.FileInfo, data []byte) {
	inode++
	mode := uint64(info.Mode().Perm())
	switch {
	case info.Mode().IsDir():
		mode |= 0040000
		if info.Mode()&os.ModeSticky != 0 {
			mode |= syscall.S_ISVTX
		}
	case info.Mode()&os.ModeSymlink != 0:
		mode |= 0120000
	case info.Mode()&os.ModeCharDevice != 0:
		mode |= 0020000
	case info.Mode()&os.ModeDevice != 0:
		mode |= 0060000
	default:
		mode |= 0100000
	}
	var rdev uint64
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		rdev = uint64(stat.Rdev)
	}
	major := (rdev >> 8) & 0xfff
	minor := (rdev & 0xff) | ((rdev >> 12) & 0xffffff00)
	_, _ = io.WriteString(out, "070701")
	for _, value := range []uint64{uint64(inode), mode, 0, 0, 1, 0, uint64(len(data)), 0, 0, major, minor, uint64(len(name) + 1), 0} {
		field(out, value)
	}
	_, _ = io.WriteString(out, name+"\x00")
	padding(out, 110+len(name)+1)
	_, _ = out.Write(data)
	padding(out, len(data))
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
			entry(out, name, info, data)
		}
		return nil
	}); err != nil {
		return err
	}
	info, err := os.Stat(root)
	if err != nil {
		return err
	}
	entry(out, "TRAILER!!!", info, nil)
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
