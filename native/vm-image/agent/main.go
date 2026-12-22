// fabric-agent is the init of the native VM image. It runs one job read from
// the virtio port named fabric.control and reports it on the same port; the
// kernel console only ever carries diagnostics.
//
// A frame is one type byte, a big-endian uint32 length and that many bytes.
//
//	guest to host: H hello (JSON), S what the guest observed and the pid of
//	               the started command (JSON), 1 stdout, 2 stderr, X exit (JSON),
//	               F agent failure (JSON)
//	host to guest: J job (JSON), I stdin bytes after a uint32 sequence, E just
//	               its uint32 sequence, O the last output frame's stream byte
//	guest to host: A acknowledges a stdin sequence with 1 on success or 0 on close
package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

const (
	protocol    = 12
	controlName = "fabric.control"
	maxFrame    = 1 << 20
	chunk       = 32 << 10
	stdinWindow = 1 << 20
	stdinFrames = stdinWindow / chunk
)

type mount struct {
	Tag       string `json:"tag"`
	Type      string `json:"type"`
	Path      string `json:"path"`
	ReadOnly  bool   `json:"readOnly"`
	Msize     int    `json:"msize"`
	Immutable bool   `json:"immutable"`
}

// rootSpec names the disk that holds the job's root filesystem.
type rootSpec struct {
	Serial string `json:"serial"`
}

type workSpec struct {
	Serial        string `json:"serial"`
	Bytes         uint64 `json:"bytes"`
	MadeBy        string `json:"madeBy"`
	Uuid          string `json:"uuid"`
	BytesPerInode uint64 `json:"bytesPerInode"`
	Grows         bool   `json:"grows"`
}

func (spec workSpec) guestFormats() (bool, error) {
	switch {
	case spec.BytesPerInode < 1024:
		return false, fmt.Errorf("disk %s names no inode spacing", spec.Serial)
	case spec.MadeBy == "guest" && spec.Uuid == "":
		return true, nil
	case spec.MadeBy == "host" && spec.Uuid != "":
		return false, nil
	}
	return false, fmt.Errorf("disk %s does not say whether its host or this guest makes its filesystem", spec.Serial)
}

// Byte strings travel as base64 so that an argument is the bytes the caller gave.
type job struct {
	WorkspaceEdits   []workspaceEdit `json:"workspaceEdits"`
	WorkspaceChanges []string        `json:"workspaceChanges"`
	WorkspaceOverlay json.RawMessage `json:"workspaceOverlay"`
	Argv             [][]byte        `json:"argv"`
	Env              [][]byte        `json:"env"`
	Cwd              []byte          `json:"cwd"`
	Stdin            bool            `json:"stdin"`
	User             string          `json:"user"`
	Mounts           []mount         `json:"mounts"`
	Root             *rootSpec       `json:"root"`
	Work             *workSpec       `json:"work"`
	// "direct" when the kernel configures a private NIC at boot. Absent, the guest has only lo.
	Network string `json:"network"`
}

// observation is the guest's own view of its size, read before the command starts.
type observation struct {
	Online      string `json:"online"`
	Present     string `json:"present"`
	MemTotalKiB uint64 `json:"memTotalKiB"`
}

type started struct {
	Pid      int         `json:"pid,omitempty"`
	Observed observation `json:"observed"`
	RootMs   *float64    `json:"rootMs,omitempty"`
}

type failure struct {
	Stage   string `json:"stage"`
	Message string `json:"message"`
	Code    string `json:"code,omitempty"`
}

func logf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "fabric-agent: "+format+"\n", args...)
}

// port is the control device in blocking mode, outside the Go poller: a read
// returns 0 while the host side is closed, which is not end of file here.
type port struct {
	fd int
	mu sync.Mutex
}

func (p *port) readFull(buffer []byte) error {
	for done := 0; done < len(buffer); {
		n, err := syscall.Read(p.fd, buffer[done:])
		if err == syscall.EINTR || err == syscall.EAGAIN {
			continue
		}
		if err != nil {
			return err
		}
		if n == 0 {
			time.Sleep(2 * time.Millisecond)
			continue
		}
		done += n
	}
	return nil
}

func (p *port) receive() (byte, []byte, error) {
	var header [5]byte
	if err := p.readFull(header[:]); err != nil {
		return 0, nil, err
	}
	size := binary.BigEndian.Uint32(header[1:])
	if size > maxFrame {
		return 0, nil, fmt.Errorf("frame of %d bytes exceeds %d", size, maxFrame)
	}
	payload := make([]byte, size)
	return header[0], payload, p.readFull(payload)
}

func (p *port) send(kind byte, payload []byte) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.sendLocked(kind, payload)
}

func (p *port) sendLocked(kind byte, payload []byte) error {
	frame := make([]byte, 5+len(payload))
	frame[0] = kind
	binary.BigEndian.PutUint32(frame[1:], uint32(len(payload)))
	copy(frame[5:], payload)
	for len(frame) > 0 {
		n, err := syscall.Write(p.fd, frame)
		if err == syscall.EINTR || err == syscall.EAGAIN {
			continue
		}
		if err != nil {
			return err
		}
		frame = frame[n:]
	}
	return nil
}

func stdinAck(sequence uint32, accepted bool) []byte {
	var ack [5]byte
	binary.BigEndian.PutUint32(ack[:], sequence)
	if accepted {
		ack[4] = 1
	}
	return ack[:]
}

func (p *port) endStdin(stdin *os.File, sequence uint32) {
	// EOF can make the command exit immediately. Send its acknowledgement before the exit frame.
	p.mu.Lock()
	defer p.mu.Unlock()
	_ = p.sendLocked('A', stdinAck(sequence, stdin.Close() == nil))
}

func (p *port) sendJSON(kind byte, value any) {
	encoded, err := json.Marshal(value)
	if err == nil {
		err = p.send(kind, encoded)
	}
	if err != nil {
		logf("cannot send %c frame: %v", kind, err)
	}
}

func openPort(portName string, flags int) (int, error) {
	deadline := time.Now().Add(10 * time.Second)
	for {
		names, _ := filepath.Glob("/sys/class/virtio-ports/*/name")
		for _, name := range names {
			text, err := os.ReadFile(name)
			if err != nil || strings.TrimSpace(string(text)) != portName {
				continue
			}
			fd, err := syscall.Open("/dev/"+filepath.Base(filepath.Dir(name)), syscall.O_RDWR|syscall.O_CLOEXEC|flags, 0)
			if err != nil {
				return -1, err
			}
			if err := awaitPortConnection(fd, portName, deadline); err != nil {
				syscall.Close(fd)
				return -1, err
			}
			return fd, nil
		}
		if time.Now().After(deadline) {
			return -1, errors.New("no virtio port named " + portName)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func setupSystem() {
	for _, entry := range []struct {
		source, target, kind, data string
		flags                      uintptr
	}{
		{"proc", "/proc", "proc", "", syscall.MS_NOSUID | syscall.MS_NODEV | syscall.MS_NOEXEC},
		{"sysfs", "/sys", "sysfs", "", syscall.MS_NOSUID | syscall.MS_NODEV | syscall.MS_NOEXEC},
		{"cgroup2", "/sys/fs/cgroup", "cgroup2", "", syscall.MS_NOSUID | syscall.MS_NODEV | syscall.MS_NOEXEC},
		{"devtmpfs", "/dev", "devtmpfs", "mode=0755", syscall.MS_NOSUID},
		{"devpts", "/dev/pts", "devpts", "mode=0620,ptmxmode=0666", syscall.MS_NOSUID | syscall.MS_NOEXEC},
		{"tmpfs", "/dev/shm", "tmpfs", "mode=1777", syscall.MS_NOSUID | syscall.MS_NODEV},
		{"tmpfs", "/run", "tmpfs", "mode=0755", syscall.MS_NOSUID | syscall.MS_NODEV},
	} {
		_ = os.MkdirAll(entry.target, 0755)
		if err := syscall.Mount(entry.source, entry.target, entry.kind, entry.flags, entry.data); err != nil {
			logf("mount %s: %v", entry.target, err)
		}
	}
	for link, target := range map[string]string{"/dev/fd": "/proc/self/fd", "/dev/stdin": "/proc/self/fd/0",
		"/dev/stdout": "/proc/self/fd/1", "/dev/stderr": "/proc/self/fd/2"} {
		_ = os.Symlink(target, link)
	}
	_ = syscall.Sethostname([]byte("fabric"))
	loopbackUp()
}

func loopbackUp() {
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		return
	}
	defer syscall.Close(fd)
	var request [40]byte // struct ifreq: a 16-byte name, then the flags
	copy(request[:], "lo")
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.SIOCGIFFLAGS, uintptr(unsafe.Pointer(&request))); errno != 0 {
		return
	}
	*(*uint16)(unsafe.Pointer(&request[16])) |= syscall.IFF_UP
	_, _, _ = syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.SIOCSIFFLAGS, uintptr(unsafe.Pointer(&request)))
}

func observe() observation {
	read := func(path string) string {
		text, _ := os.ReadFile(path)
		return strings.TrimSpace(string(text))
	}
	seen := observation{Online: read("/sys/devices/system/cpu/online"), Present: read("/sys/devices/system/cpu/present")}
	for _, line := range strings.Split(read("/proc/meminfo"), "\n") {
		if fields := strings.Fields(line); len(fields) >= 2 && fields[0] == "MemTotal:" {
			seen.MemTotalKiB, _ = strconv.ParseUint(fields[1], 10, 64)
		}
	}
	return seen
}

// reap waits as init does. Every process the command orphans becomes a child
// of this one, so it collects them all and returns when the command exits.
func reap(command int) (syscall.WaitStatus, syscall.Rusage, error) {
	for {
		var status syscall.WaitStatus
		var usage syscall.Rusage
		pid, err := syscall.Wait4(-1, &status, 0, &usage)
		if err == syscall.EINTR {
			continue
		}
		if err != nil || pid == command {
			return status, usage, err
		}
	}
}

func reapWriters() error {
	// Init adopts detached descendants as their parents exit. Reap the whole
	// tree, including Linux clone children, before inspecting its writes.
	for {
		_, err := syscall.Wait4(-1, nil, syscall.WALL, nil)
		switch err {
		case nil, syscall.EINTR:
		case syscall.ECHILD:
			return nil
		default:
			return err
		}
	}
}

func milliseconds(value syscall.Timeval) float64 {
	return float64(value.Sec)*1000 + float64(value.Usec)/1000
}

const workMount = "/run/fabric/work"

func findDisk(serial string) (string, error) {
	found := ""
	names, _ := filepath.Glob("/sys/block/vd*/serial")
	for _, name := range names {
		if text, err := os.ReadFile(name); err == nil && strings.TrimSpace(string(text)) == serial {
			if found != "" {
				return "", fmt.Errorf("more than one disk has serial %s", serial)
			}
			found = filepath.Base(filepath.Dir(name))
		}
	}
	if found == "" {
		return "", fmt.Errorf("no disk with serial %s", serial)
	}
	return found, nil
}

func checkExt4(device string, spec workSpec) error {
	file, err := os.Open(device)
	if err != nil {
		return err
	}
	defer file.Close()
	super := make([]byte, 1024)
	if _, err := file.ReadAt(super, 1024); err != nil {
		return fmt.Errorf("read the superblock of %s: %w", spec.Serial, err)
	}
	if binary.LittleEndian.Uint16(super[0x38:]) != 0xef53 {
		return fmt.Errorf("disk %s holds no ext4 filesystem", spec.Serial)
	}
	id := super[0x68:0x78]
	if uuid := fmt.Sprintf("%x-%x-%x-%x-%x", id[0:4], id[4:6], id[6:8], id[8:10], id[10:16]); uuid != spec.Uuid {
		return fmt.Errorf("disk %s holds filesystem %s, not %s", spec.Serial, uuid, spec.Uuid)
	}
	blocks := uint64(binary.LittleEndian.Uint32(super[0x04:]))
	if binary.LittleEndian.Uint32(super[0x60:])&0x80 != 0 {
		blocks |= uint64(binary.LittleEndian.Uint32(super[0x150:])) << 32
	}
	if size := blocks << (10 + binary.LittleEndian.Uint32(super[0x18:])); size != spec.Bytes {
		return fmt.Errorf("the filesystem on disk %s spans %d bytes of %d", spec.Serial, size, spec.Bytes)
	}
	return nil
}

// BusyBox mke2fs makes ext2, where fallocate fails. This is the feature ext4 needs for it: the kernel then
// gives every new file extents. BusyBox leaves metadata checksums off, so the superblock carries none to update.
func enableExtents(device string) error {
	file, err := os.OpenFile(device, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	const incompatibleFeatures, extents = 1024 + 0x60, 0x40
	features := make([]byte, 4)
	if _, err := file.ReadAt(features, incompatibleFeatures); err != nil {
		return err
	}
	binary.LittleEndian.PutUint32(features, binary.LittleEndian.Uint32(features)|extents)
	if _, err := file.WriteAt(features, incompatibleFeatures); err != nil {
		return err
	}
	return file.Sync()
}

// The host writes the work disk through its page cache, which asks for unbroken memory as large as the request, up to
// 2 MiB. A host whose free memory is in smaller pieces then reclaims and swaps with plenty free. Linux would send 4 MiB.
// QEMU is told not to merge requests, or it would undo this.
const workRequestKiB = "1024"

func limitRequests(block string) error {
	return os.WriteFile(filepath.Join(block, "queue/max_sectors_kb"), []byte(workRequestKiB), 0)
}

func prepareWork(spec workSpec) error {
	format, err := spec.guestFormats()
	if err != nil {
		return err
	}
	name, err := findDisk(spec.Serial)
	if err != nil {
		return err
	}
	read := func(attribute string) string {
		text, _ := os.ReadFile("/sys/block/" + name + "/" + attribute)
		return strings.TrimSpace(string(text))
	}
	if read("ro") != "0" {
		return fmt.Errorf("disk %s is read-only", spec.Serial)
	}
	if sectors, err := strconv.ParseUint(read("size"), 10, 64); err != nil || sectors*512 != spec.Bytes {
		return fmt.Errorf("disk %s has %s sectors, not the %d bytes the host allocated", spec.Serial, read("size"), spec.Bytes)
	}
	if err := limitRequests("/sys/block/" + name); err != nil {
		return fmt.Errorf("limit requests to disk %s: %w", spec.Serial, err)
	}
	device := "/dev/" + name
	if format {
		spacing := strconv.FormatUint(spec.BytesPerInode, 10)
		if output, err := exec.Command("/bin/mke2fs", "-F", "-b", "4096", "-I", "256", "-i", spacing, "-m", "0", device).CombinedOutput(); err != nil {
			return fmt.Errorf("format %s: %w: %s", spec.Serial, err, strings.TrimSpace(string(output)))
		}
		if err := enableExtents(device); err != nil {
			return fmt.Errorf("enable extents on %s: %w", spec.Serial, err)
		}
	} else if err := checkExt4(device, spec); err != nil {
		return err
	}
	if err := os.MkdirAll(workMount, 0755); err != nil {
		return err
	}
	options := "nodiscard"
	if limited, err := hasProjectQuota(device); err != nil {
		return fmt.Errorf("read the superblock of %s: %w", spec.Serial, err)
	} else if limited {
		// The kernel enforces project limits only when the first mount asks for them.
		options += ",prjquota"
	}
	if spec.Grows {
		// Writing the empty inode tables would take 3% of the disk's size on the host.
		options += ",noinit_itable"
	}
	if err := syscall.Mount(device, workMount, "ext4", 0, options); err != nil {
		return fmt.Errorf("mount ext4 %s: %w", spec.Serial, err)
	}
	var usable syscall.Statfs_t
	if err := syscall.Statfs(workMount, &usable); err != nil {
		return err
	}
	const leastFreeShare = 4
	if usable.Ffree < spec.Bytes/spec.BytesPerInode/leastFreeShare || usable.Bavail*uint64(usable.Bsize) < spec.Bytes/2 {
		return fmt.Errorf("disk %s offers %d usable bytes and %d inodes of its %d bytes", spec.Serial, usable.Bavail*uint64(usable.Bsize), usable.Ffree, spec.Bytes)
	}
	if spec.Grows {
		work, err := os.Open(workMount)
		if err != nil {
			return err
		}
		go returnBlocks(work)
	}
	return nil
}

// hasProjectQuota reports whether the ext4 filesystem on device can limit what a project's files use.
func hasProjectQuota(device string) (bool, error) {
	file, err := os.Open(device)
	if err != nil {
		return false, err
	}
	defer file.Close()
	// s_feature_ro_compat, in the superblock that starts at byte 1024.
	var features [4]byte
	if _, err := file.ReadAt(features[:], 1024+0x64); err != nil {
		return false, err
	}
	return binary.LittleEndian.Uint32(features[:])&0x2000 != 0, nil
}

// The initial RAM filesystem does not support pivot_root.
func enterRoot(spec *rootSpec, workspace bool) error {
	const lower, root = "/run/fabric/lower", "/run/fabric/root"
	upper, work := workMount+"/upper", workMount+"/work"
	for _, directory := range []string{lower, root} {
		if err := os.MkdirAll(directory, 0755); err != nil {
			return err
		}
	}
	if spec != nil {
		name, err := findDisk(spec.Serial)
		if err != nil {
			return err
		}
		if err := syscall.Mount("/dev/"+name, lower, "ext4", syscall.MS_RDONLY, ""); err != nil {
			return fmt.Errorf("mount ext4 %s: %w", spec.Serial, err)
		}
	} else {
		// A bind without MS_REC leaves out /proc, /sys, /dev and /run, so the lower holds only the image's files.
		if err := syscall.Mount("/", lower, "", syscall.MS_BIND, ""); err != nil {
			return fmt.Errorf("bind the image's files: %w", err)
		}
		if err := syscall.Mount("", lower, "", syscall.MS_BIND|syscall.MS_REMOUNT|syscall.MS_RDONLY, ""); err != nil {
			return fmt.Errorf("make the image's files read-only: %w", err)
		}
	}
	for _, directory := range []string{upper, work} {
		if err := os.Mkdir(directory, 0755); err != nil {
			return err
		}
	}
	// The overlay's root directory is the upper directory, so its mode must not depend on the umask.
	if err := os.Chmod(upper, 0755); err != nil {
		return err
	}
	options := "lowerdir=" + lower + ",upperdir=" + upper + ",workdir=" + work
	if workspace {
		options += ",redirect_dir=on"
	}
	if err := syscall.Mount("overlay", root, "overlay", 0, options); err != nil {
		return fmt.Errorf("mount overlay: %w", err)
	}
	for _, system := range []string{"/proc", "/sys", "/dev"} {
		if err := os.MkdirAll(root+system, 0755); err != nil {
			return err
		}
		if err := syscall.Mount(system, root+system, "", syscall.MS_MOVE, ""); err != nil {
			return fmt.Errorf("move %s: %w", system, err)
		}
	}
	if spec == nil {
		for _, directory := range []string{"/tmp", "/var/tmp"} {
			if err := os.MkdirAll(root+directory, 0777); err != nil {
				return err
			}
			if err := os.Chmod(root+directory, 0777|os.ModeSticky); err != nil {
				return err
			}
		}
	} else if info, err := os.Stat(root + "/etc/hosts"); err != nil || info.Size() == 0 {
		// An exported container has an empty /etc/hosts, because its runtime supplied the file.
		_ = os.MkdirAll(root+"/etc", 0755)
		_ = os.WriteFile(root+"/etc/hosts", []byte("127.0.0.1 localhost\n::1 localhost\n"), 0644)
	}
	if err := os.Chdir(root); err != nil {
		return err
	}
	if err := syscall.Mount(".", "/", "", syscall.MS_MOVE, ""); err != nil {
		return fmt.Errorf("move the root: %w", err)
	}
	if err := syscall.Chroot("."); err != nil {
		return err
	}
	return os.Chdir("/")
}

func uptimeMs() float64 {
	text, _ := os.ReadFile("/proc/uptime")
	fields := strings.Fields(string(text))
	if len(fields) == 0 {
		return 0
	}
	seconds, _ := strconv.ParseFloat(fields[0], 64)
	return seconds * 1000
}

func kernelRelease() string {
	var name syscall.Utsname
	if syscall.Uname(&name) != nil {
		return ""
	}
	release := make([]byte, 0, len(name.Release))
	for _, c := range name.Release {
		if c == 0 {
			break
		}
		release = append(release, byte(c))
	}
	return string(release)
}

func errorCode(err error) string {
	var errno syscall.Errno
	if errors.As(err, &errno) {
		switch errno {
		case syscall.ENOENT:
			return "ENOENT"
		case syscall.EACCES:
			return "EACCES"
		case syscall.ENOEXEC:
			return "ENOEXEC"
		case syscall.ENOTDIR:
			return "ENOTDIR"
		}
		return "E" + strconv.Itoa(int(errno))
	}
	return ""
}

// The 9p fd transport uses kernel_read and kernel_write. The virtio port
// supports userspace I/O, so a socketpair bridges it to the kernel client.
func mountExport(entry mount, flags uintptr) (func(), error) {
	if entry.Immutable && flags&syscall.MS_RDONLY == 0 {
		return nil, fmt.Errorf("immutable exports are read-only")
	}
	fd, err := openPort(entry.Tag, syscall.O_NONBLOCK)
	if err != nil {
		return nil, err
	}
	device := os.NewFile(uintptr(fd), entry.Tag)
	pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC|syscall.SOCK_NONBLOCK, 0)
	if err != nil {
		device.Close()
		return nil, err
	}
	defer syscall.Close(pair[0])
	bridge := os.NewFile(uintptr(pair[1]), "socketpair")
	closeBridge := sync.OnceFunc(func() {
		bridge.Close()
		device.Close()
	})
	copyStream := func(dst, src *os.File) {
		defer closeBridge()
		var input io.Reader = src
		if src == device {
			input = exportReader{device}
		}
		n, err := io.Copy(dst, input)
		if err != nil && !errors.Is(err, os.ErrClosed) {
			logf("export %s stream %s to %s after %d bytes: %v", entry.Tag, src.Name(), dst.Name(), n, err)
		}
	}
	go copyStream(bridge, device)
	go copyStream(device, bridge)
	// cache=none refuses a shared writable mmap, which the kernel build's
	// relacheck needs. cache=mmap allows it and flushes the mapping when it
	// is unmapped. directio keeps read and write unbuffered, and lookups and
	// stats still ask the host, so a guest sees another guest's finished
	// change at its next command, as with cache=none.
	cache := "cache=mmap,directio"
	if entry.Immutable {
		cache = "cache=loose,ignoreqv"
	}
	data := fmt.Sprintf("trans=fd,rfdno=%d,wfdno=%d,version=9p2000.L,msize=%d,aname=fs1,%s,noxattr,access=client", pair[0], pair[0], entry.Msize, cache)
	if err := syscall.Mount(entry.Tag, entry.Path, "9p", flags, data); err != nil {
		closeBridge()
		return nil, err
	}
	return closeBridge, nil
}

func attach(mounts []mount) ([]func(), error) {
	attached := make([]func(), 0, len(mounts))
	for _, entry := range mounts {
		if err := os.MkdirAll(entry.Path, 0755); err != nil {
			return attached, err
		}
		var flags uintptr
		if entry.ReadOnly {
			flags = syscall.MS_RDONLY
		}
		var closeBridge func()
		var err error
		switch entry.Type {
		case "virtiofs":
			err = syscall.Mount(entry.Tag, entry.Path, "virtiofs", flags, "")
		case "9p":
			err = syscall.Mount(entry.Tag, entry.Path, "9p", flags, "trans=virtio,version=9p2000.L,msize=1048576")
		case "export":
			closeBridge, err = mountExport(entry, flags)
		default:
			return attached, fmt.Errorf("unknown mount type %q", entry.Type)
		}
		if err != nil {
			return attached, fmt.Errorf("mount %s at %s: %w", entry.Type, entry.Path, err)
		}
		attached = append(attached, closeBridge)
	}
	return attached, nil
}

func unmountGuestPath(path string) {
	var err error
	for attempt := 0; attempt < 200; attempt++ {
		if err = syscall.Unmount(path, 0); err != syscall.EBUSY {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if err != nil {
		logf("unmount %s: %v", path, err)
		_ = syscall.Unmount(path, syscall.MNT_DETACH)
		syscall.Sync()
	}
}

// detach flushes the job's writes to the host before the exit is reported.
func detach(mounts []mount, bridges []func()) {
	if len(mounts) == 0 {
		return
	}
	syscall.Sync()
	for i := len(mounts) - 1; i >= 0; i-- {
		unmountGuestPath(mounts[i].Path)
		if bridges[i] != nil {
			bridges[i]()
		}
	}
}

// lookPath finds the command as a shell does. A file that is missing is the
// shell's exit status 127 and one that cannot be executed is 126, including a
// bare name whose only match on PATH is not executable.
func lookPath(file, cwd string, env []string) (string, int) {
	if strings.Contains(file, "/") {
		path := file
		if !filepath.IsAbs(path) {
			path = filepath.Join(cwd, path)
		}
		info, err := os.Stat(path)
		switch {
		case err != nil:
			return "", 127
		case !info.Mode().IsRegular() || info.Mode()&0111 == 0:
			return "", 126
		}
		return file, 0
	}
	path := "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
	for _, entry := range env {
		if value, found := strings.CutPrefix(entry, "PATH="); found {
			path = value
		}
	}
	status := 127
	for _, directory := range strings.Split(path, ":") {
		if !filepath.IsAbs(directory) {
			directory = filepath.Join(cwd, directory)
		}
		candidate := filepath.Join(directory, file)
		if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() {
			if info.Mode()&0111 != 0 {
				return candidate, 0
			}
			status = 126
		}
	}
	return "", status
}

// credential resolves the job's user against /etc/passwd of the root this
// process is in, by name or by number, and returns the user's home directory.
// A number without an entry names itself, and its group is the same number.
func credential(user string) (*syscall.Credential, string, error) {
	parse := func(text string) (uint32, bool) {
		value, err := strconv.ParseUint(text, 10, 32)
		return uint32(value), err == nil
	}
	name, group, hasGroup := strings.Cut(user, ":")
	uid, numeric := parse(name)
	if name == "" {
		numeric = true
	}
	gid, home, found := uid, "/", false
	passwd, _ := os.ReadFile("/etc/passwd")
	for _, line := range strings.Split(string(passwd), "\n") {
		fields := strings.Split(line, ":")
		if len(fields) < 6 {
			continue
		}
		entryUid, okUid := parse(fields[2])
		entryGid, okGid := parse(fields[3])
		if okUid && okGid && ((numeric && entryUid == uid) || (!numeric && fields[0] == name)) {
			uid, gid, home, found = entryUid, entryGid, fields[5], true
			break
		}
	}
	if !found && !numeric {
		return nil, "", fmt.Errorf("the root has no user %q; pass a numeric uid", name)
	}
	if hasGroup {
		var ok bool
		if gid, ok = parse(group); !ok {
			return nil, "", fmt.Errorf("group %q must be a numeric gid", group)
		}
	}
	if user == "" {
		return nil, home, nil
	}
	return &syscall.Credential{Uid: uid, Gid: gid, Groups: []uint32{gid}}, home, nil
}

var signalNames = []string{"", "SIGHUP", "SIGINT", "SIGQUIT", "SIGILL", "SIGTRAP", "SIGABRT", "SIGBUS", "SIGFPE", "SIGKILL",
	"SIGUSR1", "SIGSEGV", "SIGUSR2", "SIGPIPE", "SIGALRM", "SIGTERM", "SIGSTKFLT", "SIGCHLD", "SIGCONT", "SIGSTOP", "SIGTSTP",
	"SIGTTIN", "SIGTTOU", "SIGURG", "SIGXCPU", "SIGXFSZ", "SIGVTALRM", "SIGPROF", "SIGWINCH", "SIGIO", "SIGPWR", "SIGSYS"}

func run(control *port, work job) {
	fail := func(stage string, err error) {
		control.sendJSON('F', failure{Stage: stage, Message: err.Error(), Code: errorCode(err)})
	}
	if len(work.Argv) == 0 || len(work.Argv[0]) == 0 {
		fail("job", errors.New("the job names no command"))
		return
	}
	if work.WorkspaceEdits != nil && work.WorkspaceChanges == nil {
		fail("job", errors.New("workspace edits require a workspace job"))
		return
	}
	collectChanges := len(work.WorkspaceChanges) != 0
	if work.WorkspaceChanges != nil {
		if work.Root == nil || string(work.Cwd) != workspaceDirectory || len(work.Mounts) != 1 ||
			work.Mounts[0].Path != workspaceOutput || work.Mounts[0].ReadOnly {
			fail("job", errors.New("workspace changes require a root, cwd /workspace and one writable /out mount"))
			return
		}
		if err := validateWorkspaceSelectors(work.WorkspaceChanges); err != nil {
			fail("job", err)
			return
		}
	}
	overlay, err := checkWorkspaceOverlay(work)
	if err != nil {
		fail("job", err)
		return
	}
	if work.Network != "" && work.Network != "direct" {
		fail("job", fmt.Errorf("unknown network %q", work.Network))
		return
	}
	if work.Work == nil {
		fail("job", errors.New("the job names no work disk"))
		return
	}
	if err := prepareWork(*work.Work); err != nil {
		fail("work", err)
		return
	}
	overlayDirectory := -1
	closeOverlayDirectory := func() {
		if overlayDirectory >= 0 {
			_ = syscall.Close(overlayDirectory)
			overlayDirectory = -1
		}
	}
	defer closeOverlayDirectory()
	if overlay {
		if overlayDirectory, err = openWorkspaceOverlay(); err != nil {
			fail("workspace-overlay", err)
			return
		}
	}
	var rootMs *float64
	entering := time.Now()
	if err := enterRoot(work.Root, work.WorkspaceChanges != nil); err != nil {
		fail("root", err)
		return
	}
	if work.Root != nil {
		elapsed := float64(time.Since(entering).Microseconds()) / 1000
		rootMs = &elapsed
	}
	if work.Network == "direct" {
		if err := configureResolver(); err != nil {
			fail("network", err)
			return
		}
	}
	attached, err := attach(work.Mounts)
	var output *os.File
	overlaid := false
	release := sync.OnceFunc(func() {
		if output != nil {
			output.Close()
		}
		if overlaid {
			unmountGuestPath(workspaceDirectory)
		}
		detach(work.Mounts[:len(attached)], attached)
	})
	defer release()
	if err != nil {
		release()
		fail("mount", err)
		return
	}
	if overlay {
		err = mountWorkspaceOverlay(overlayDirectory)
		closeOverlayDirectory()
		if err != nil {
			release()
			fail("workspace-overlay", err)
			return
		}
		overlaid = true
	}
	if len(work.WorkspaceEdits) > 0 {
		root, err := openWorkspaceDirectory(workspaceDirectory)
		if err == nil {
			err = applyWorkspaceEdits(root, work.WorkspaceEdits)
			root.Close()
		}
		if err != nil {
			release()
			fail("workspace-edits", err)
			return
		}
	}
	args := make([]string, len(work.Argv))
	for i, arg := range work.Argv {
		args[i] = string(arg)
	}
	env := make([]string, len(work.Env))
	for i, entry := range work.Env {
		env[i] = string(entry)
	}
	identity, home, err := credential(work.User)
	if err != nil {
		fail("user", err)
		return
	}
	// A root has users with home directories. The image's own userland keeps the environment the job gave.
	if work.Root != nil && !slices.ContainsFunc(env, func(entry string) bool { return strings.HasPrefix(entry, "HOME=") }) {
		env = append(env, "HOME="+home)
	}
	if info, err := os.Stat(string(work.Cwd)); err != nil || !info.IsDir() {
		fail("cwd", fmt.Errorf("%s is not a directory in the guest", work.Cwd))
		return
	}
	seen := observe()
	// The job ran and its command could not start, which a shell reports as the command's status.
	notStarted := func(status int, reason string) {
		control.sendJSON('S', started{Observed: seen, RootMs: rootMs})
		_ = control.send('2', []byte(fmt.Sprintf("fabric: %s: %s\n", args[0], reason)))
		release()
		control.sendJSON('X', map[string]any{"wallMs": 0, "userMs": 0, "systemMs": 0, "exitCode": status})
	}
	path, shellStatus := lookPath(args[0], string(work.Cwd), env)
	if shellStatus != 0 {
		notStarted(shellStatus, map[int]string{126: "cannot execute", 127: "command not found"}[shellStatus])
		return
	}
	var baseline map[string]workspaceEntry
	var workspaceBuffer []byte
	if collectChanges {
		workspaceBuffer = make([]byte, 64<<10)
		baseline, err = baselineWorkspace(work.WorkspaceChanges, workspaceBuffer)
		if err == nil {
			output, err = openWorkspaceDirectory(workspaceOutput)
		}
		if err != nil {
			release()
			fail("workspace-changes", err)
			return
		}
	}
	stdout, stdoutWriter, _ := os.Pipe()
	stderr, stderrWriter, _ := os.Pipe()
	command := &exec.Cmd{Path: path, Args: args, Env: env, Dir: string(work.Cwd), Stdout: stdoutWriter, Stderr: stderrWriter,
		SysProcAttr: &syscall.SysProcAttr{Setsid: true, Credential: identity}}
	var stdin, stdinReader *os.File
	if work.Stdin {
		stdinReader, stdin, err = os.Pipe()
		if err != nil {
			fail("stdin", err)
			return
		}
		command.Stdin = stdinReader
		defer stdinReader.Close()
		defer stdin.Close()
		size, _, errno := syscall.Syscall(syscall.SYS_FCNTL, stdin.Fd(), syscall.F_GETPIPE_SZ, 0)
		if errno == 0 && size > 64<<10 {
			_, _, errno = syscall.Syscall(syscall.SYS_FCNTL, stdin.Fd(), syscall.F_SETPIPE_SZ, 64<<10)
		}
		if errno != 0 {
			fail("stdin", errno)
			return
		}
	}
	begun := time.Now()
	err = command.Start()
	if stdinReader != nil {
		stdinReader.Close()
	}
	stdoutWriter.Close()
	stderrWriter.Close()
	if err != nil {
		// lookPath found the file, so the kernel refused to run it: no permission, no format it knows, or a missing interpreter.
		reason := err
		var refused *os.PathError
		if errors.As(err, &refused) {
			reason = refused.Err
		}
		notStarted(126, "cannot execute: "+reason.Error())
		return
	}
	control.sendJSON('S', started{Pid: command.Process.Pid, Observed: seen, RootMs: rootMs})

	// A stream sends its next frame once the host has taken the last one. The host's reader then never waits
	// on output, so it reads an acknowledgement that one of its output callbacks is waiting for.
	took := map[byte]chan struct{}{'1': make(chan struct{}, 1), '2': make(chan struct{}, 1)}
	var streams sync.WaitGroup
	for kind, stream := range map[byte]*os.File{'1': stdout, '2': stderr} {
		streams.Add(1)
		go func() {
			defer streams.Done()
			buffer := make([]byte, chunk)
			for {
				n, err := stream.Read(buffer)
				if n > 0 {
					if control.send(kind, buffer[:n]) != nil {
						return
					}
					<-took[kind]
				}
				if err != nil {
					return
				}
			}
		}()
	}
	// A blocked stdin pipe must leave the control reader free to take output acknowledgements.
	type input struct {
		sequence uint32
		data     []byte
		end      bool
	}
	inputs := make(chan input, stdinFrames)
	var pendingBytes, pendingFrames atomic.Int32
	if stdin != nil {
		go func() {
			open := true
			for packet := range inputs {
				if packet.end {
					pendingFrames.Add(-1)
					control.endStdin(stdin, packet.sequence)
					return
				}
				if open {
					_, err := stdin.Write(packet.data)
					open = err == nil
				}
				pendingBytes.Add(-int32(len(packet.data)))
				pendingFrames.Add(-1)
				if control.send('A', stdinAck(packet.sequence, open)) != nil {
					return
				}
			}
		}()
	}
	go func() {
		var last uint32
		ended := false
		for {
			kind, payload, err := control.receive()
			if err != nil {
				return
			}
			switch {
			case kind == 'O' && len(payload) == 1 && took[payload[0]] != nil:
				took[payload[0]] <- struct{}{}
			case (kind == 'I' || kind == 'E') && stdin != nil:
				end := kind == 'E'
				if ended || len(payload) < 4 || len(payload) > 4+chunk || end != (len(payload) == 4) ||
					last == ^uint32(0) || binary.BigEndian.Uint32(payload) != last+1 ||
					pendingFrames.Load() >= stdinFrames || pendingBytes.Load()+int32(len(payload)-4) > stdinWindow {
					control.sendJSON('F', failure{Stage: "stdin", Message: "Invalid input sequence or window"})
					return
				}
				last++
				ended = end
				pendingFrames.Add(1)
				pendingBytes.Add(int32(len(payload) - 4))
				inputs <- input{last, payload[4:], end}
			default:
				logf("unexpected %c frame from the host", kind)
				return
			}
		}
	}()

	status, usage, err := reap(command.Process.Pid)
	wallMs := float64(time.Since(begun).Microseconds()) / 1000
	// The machine exists for this command. Whatever it left running holds the
	// output pipes open, so end it and then drain what was already written.
	killErr := syscall.Kill(-1, syscall.SIGKILL)
	var changeErr error
	if collectChanges && err == nil && status.Exited() && status.ExitStatus() == 0 {
		if killErr != nil && killErr != syscall.ESRCH {
			changeErr = fmt.Errorf("kill remaining guest processes: %w", killErr)
		} else if reapErr := reapWriters(); reapErr != nil {
			changeErr = fmt.Errorf("reap remaining guest processes: %w", reapErr)
		}
		if changeErr != nil {
			release()
			fail("workspace-changes", changeErr)
			return
		}
		changeErr = collectWorkspaceChanges(output, work.WorkspaceChanges, baseline, workspaceBuffer)
	}
	streams.Wait()
	release()
	if err != nil {
		fail("wait", err)
		return
	}
	if changeErr != nil {
		fail("workspace-changes", changeErr)
		return
	}
	report := map[string]any{"wallMs": wallMs, "userMs": milliseconds(usage.Utime), "systemMs": milliseconds(usage.Stime),
		"maxRssKiB": usage.Maxrss}
	if status.Signaled() {
		number := int(status.Signal())
		report["signalNumber"] = number
		report["signal"] = "SIG" + strconv.Itoa(number)
		if number < len(signalNames) {
			report["signal"] = signalNames[number]
		}
	} else {
		report["exitCode"] = status.ExitStatus()
	}
	control.sendJSON('X', report)
}

func powerOff() {
	syscall.Sync()
	_ = syscall.Reboot(syscall.LINUX_REBOOT_CMD_POWER_OFF)
	select {}
}

func main() {
	// Starting a command holds a P in vfork until the child's execve returns.
	// A command on an export needs the bridge goroutines to carry that
	// execve's 9p reads, so they need a second P, even with one vCPU.
	runtime.GOMAXPROCS(max(2, runtime.NumCPU()))
	if os.Getpid() != 1 {
		fmt.Fprintln(os.Stderr, "fabric-agent runs only as init of the native VM image")
		os.Exit(2)
	}
	defer powerOff()
	defer func() {
		if problem := recover(); problem != nil {
			logf("panic: %v", problem)
		}
	}()
	setupSystem()
	go returnCache()
	controlFD, err := openPort(controlName, 0)
	if err != nil {
		logf("control channel: %v", err)
		return
	}
	control := &port{fd: controlFD}
	control.sendJSON('H', map[string]any{"protocol": protocol, "kernel": kernelRelease(), "arch": runtime.GOARCH, "uptimeMs": uptimeMs()})
	kind, payload, err := control.receive()
	if err != nil || kind != 'J' {
		logf("expected a job frame, got %q: %v", kind, err)
		return
	}
	var work job
	if err := json.Unmarshal(payload, &work); err != nil {
		control.sendJSON('F', failure{Stage: "job", Message: err.Error()})
		return
	}
	run(control, work)
	// The host stops the machine when it has the result; this is the fallback.
	time.Sleep(200 * time.Millisecond)
}
