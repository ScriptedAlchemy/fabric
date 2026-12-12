package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"syscall"
)

// stubPath is where a redirected exec lands. It must be no longer than any path it replaces.
const stubPath = "/.s"

// The stub file is a FUSE filesystem whose root is one regular file holding this binary.
// Exec opens the file after it has copied the path and before it releases a vfork parent,
// so the FUSE_OPEN request is the moment to put the caller's original path bytes back.
type stubFile struct {
	fd     int
	data   []byte
	opened func(tid int) // called before each FUSE_OPEN is answered
}

const (
	fuseInit    = 26
	fuseGetattr = 3
	fuseOpen    = 14
	fuseRead    = 15
	fuseRelease = 18
	fuseFlush   = 25
	fuseForget  = 2
	fuseIntr    = 36
	fuseDestroy = 38

	fuseAsyncRead  = 1
	fopenKeepCache = 1 << 1
)

func mountStubFile(data []byte, opened func(tid int)) (*stubFile, error) {
	if len(data) == 0 {
		return nil, fmt.Errorf("missing embedded Span stub")
	}
	syscall.Unmount(stubPath, syscall.MNT_DETACH)
	if err := createStubMountPoint(); err != nil {
		return nil, err
	}
	fd, err := syscall.Open("/dev/fuse", syscall.O_RDWR|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	opts := fmt.Sprintf("fd=%d,rootmode=100755,user_id=0,group_id=0,allow_other", fd)
	if err := syscall.Mount("fabric-span", stubPath, "fuse", syscall.MS_NOSUID|syscall.MS_NODEV, opts); err != nil {
		syscall.Close(fd)
		return nil, fmt.Errorf("mount %s: %w", stubPath, err)
	}
	s := &stubFile{fd: fd, data: data, opened: opened}
	go s.serve()
	return s, nil
}

// createStubMountPoint makes the file the stub file system mounts over. A member with a read-only root makes it
// before it seals the root, so it may already exist.
func createStubMountPoint() error {
	file, err := os.OpenFile(stubPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o755)
	if errors.Is(err, os.ErrExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return file.Close()
}

func (s *stubFile) unmount() {
	syscall.Unmount(stubPath, syscall.MNT_DETACH)
	os.Remove(stubPath)
}

func (s *stubFile) serve() {
	le := binary.LittleEndian
	buf := make([]byte, 1<<20+4096)
	for {
		n, err := syscall.Read(s.fd, buf)
		switch err {
		case nil:
		case syscall.EINTR, syscall.ENOENT, syscall.EAGAIN:
			continue
		default:
			return
		}
		in := buf[:n]
		op, unique, tid, body := le.Uint32(in[4:]), le.Uint64(in[8:]), int(le.Uint32(in[32:])), in[40:]
		var out []byte
		var errno syscall.Errno
		switch op {
		case fuseInit:
			out = make([]byte, 64)
			le.PutUint32(out[0:], 7)
			le.PutUint32(out[4:], min(le.Uint32(body[4:]), 31))
			le.PutUint32(out[8:], le.Uint32(body[8:]))
			le.PutUint32(out[12:], fuseAsyncRead)
			le.PutUint16(out[16:], 16)
			le.PutUint16(out[18:], 12)
			le.PutUint32(out[20:], 128<<10)
			le.PutUint32(out[24:], 1)
		case fuseGetattr:
			out = make([]byte, 16+88)
			le.PutUint64(out[0:], 1<<30)
			attr := out[16:]
			le.PutUint64(attr[0:], 1)
			le.PutUint64(attr[8:], uint64(len(s.data)))
			le.PutUint64(attr[16:], uint64(len(s.data)+511)/512)
			le.PutUint32(attr[60:], 0o100755)
			le.PutUint32(attr[64:], 1)
			le.PutUint32(attr[80:], 4096)
		case fuseOpen:
			s.opened(tid)
			out = make([]byte, 16)
			le.PutUint32(out[8:], fopenKeepCache)
		case fuseRead:
			off, size := le.Uint64(body[8:]), uint64(le.Uint32(body[16:]))
			if off < uint64(len(s.data)) {
				out = s.data[off:min(off+size, uint64(len(s.data)))]
			}
		case fuseRelease, fuseFlush:
		case fuseForget, fuseIntr:
			continue
		case fuseDestroy:
			return
		default:
			errno = syscall.ENOSYS
		}
		if errno != 0 {
			out = nil
		}
		reply := make([]byte, 16, 16+len(out))
		le.PutUint32(reply[0:], uint32(16+len(out)))
		le.PutUint32(reply[4:], uint32(-int32(errno)))
		le.PutUint64(reply[8:], unique)
		syscall.Write(s.fd, append(reply, out...))
	}
}
