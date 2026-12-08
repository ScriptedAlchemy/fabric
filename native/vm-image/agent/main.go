// fabric-agent is the init of the native VM image. It runs one job read from
// the virtio port named fabric.control and reports it on the same port; the
// kernel console only ever carries diagnostics.
//
// A frame is one type byte, a big-endian uint32 length and that many bytes.
//
//	guest to host: H hello (JSON), S what the guest observed and the pid of
//	               the started command (JSON), 1 stdout, 2 stderr, X exit (JSON),
//	               F failure before the command ran (JSON)
//	host to guest: J job (JSON), I stdin bytes, E end of stdin
package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	protocol    = 2
	controlName = "fabric.control"
	maxFrame    = 1 << 20
	chunk       = 32 << 10
)

type mount struct {
	Tag      string `json:"tag"`
	Type     string `json:"type"`
	Path     string `json:"path"`
	ReadOnly bool   `json:"readOnly"`
}

// Byte strings travel as base64 so that an argument is the bytes the caller gave.
type job struct {
	Argv   [][]byte `json:"argv"`
	Env    [][]byte `json:"env"`
	Cwd    []byte   `json:"cwd"`
	Stdin  bool     `json:"stdin"`
	User   string   `json:"user"`
	Mounts []mount  `json:"mounts"`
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
	frame := make([]byte, 5+len(payload))
	frame[0] = kind
	binary.BigEndian.PutUint32(frame[1:], uint32(len(payload)))
	copy(frame[5:], payload)
	p.mu.Lock()
	defer p.mu.Unlock()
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

func (p *port) sendJSON(kind byte, value any) {
	encoded, err := json.Marshal(value)
	if err == nil {
		err = p.send(kind, encoded)
	}
	if err != nil {
		logf("cannot send %c frame: %v", kind, err)
	}
}

func openControl() (*port, error) {
	deadline := time.Now().Add(10 * time.Second)
	for {
		names, _ := filepath.Glob("/sys/class/virtio-ports/*/name")
		for _, name := range names {
			text, err := os.ReadFile(name)
			if err != nil || strings.TrimSpace(string(text)) != controlName {
				continue
			}
			fd, err := syscall.Open("/dev/"+filepath.Base(filepath.Dir(name)), syscall.O_RDWR|syscall.O_CLOEXEC, 0)
			if err != nil {
				return nil, err
			}
			return &port{fd: fd}, nil
		}
		if time.Now().After(deadline) {
			return nil, errors.New("no virtio port named " + controlName)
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
		{"tmpfs", "/tmp", "tmpfs", "mode=1777", syscall.MS_NOSUID | syscall.MS_NODEV},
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

func milliseconds(value syscall.Timeval) float64 {
	return float64(value.Sec)*1000 + float64(value.Usec)/1000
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

func attach(mounts []mount) (int, error) {
	for index, entry := range mounts {
		data := ""
		switch entry.Type {
		case "virtiofs":
		case "9p":
			data = "trans=virtio,version=9p2000.L,msize=1048576"
		default:
			return index, fmt.Errorf("unknown mount type %q", entry.Type)
		}
		if err := os.MkdirAll(entry.Path, 0755); err != nil {
			return index, err
		}
		var flags uintptr
		if entry.ReadOnly {
			flags = syscall.MS_RDONLY
		}
		if err := syscall.Mount(entry.Tag, entry.Path, entry.Type, flags, data); err != nil {
			return index, fmt.Errorf("mount %s at %s: %w", entry.Type, entry.Path, err)
		}
	}
	return len(mounts), nil
}

// detach flushes the job's writes to the host before the exit is reported.
func detach(mounts []mount) {
	if len(mounts) == 0 {
		return
	}
	syscall.Sync()
	for i := len(mounts) - 1; i >= 0; i-- {
		var err error
		for attempt := 0; attempt < 200; attempt++ {
			if err = syscall.Unmount(mounts[i].Path, 0); err != syscall.EBUSY {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if err != nil {
			logf("unmount %s: %v", mounts[i].Path, err)
			_ = syscall.Unmount(mounts[i].Path, syscall.MNT_DETACH)
			syscall.Sync()
		}
	}
}

// lookPath finds the command as a shell does. A file that is missing is the
// shell's exit status 127 and one that cannot be executed is 126.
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
	for _, directory := range strings.Split(path, ":") {
		if !filepath.IsAbs(directory) {
			directory = filepath.Join(cwd, directory)
		}
		candidate := filepath.Join(directory, file)
		if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() && info.Mode()&0111 != 0 {
			return candidate, 0
		}
	}
	return "", 127
}

func credential(user string) (*syscall.Credential, error) {
	if user == "" {
		return nil, nil
	}
	parse := func(text string) (uint32, bool) {
		value, err := strconv.ParseUint(text, 10, 32)
		return uint32(value), err == nil
	}
	name, group, hasGroup := strings.Cut(user, ":")
	uid, numeric := parse(name)
	gid := uid
	if !numeric {
		passwd, _ := os.ReadFile("/etc/passwd")
		found := false
		for _, line := range strings.Split(string(passwd), "\n") {
			fields := strings.Split(line, ":")
			if len(fields) >= 4 && fields[0] == name {
				var okUid, okGid bool
				uid, okUid = parse(fields[2])
				gid, okGid = parse(fields[3])
				found = okUid && okGid
				break
			}
		}
		if !found {
			return nil, fmt.Errorf("the image has no user %q; pass a numeric uid", name)
		}
	}
	if hasGroup {
		var ok bool
		if gid, ok = parse(group); !ok {
			return nil, fmt.Errorf("group %q must be a numeric gid", group)
		}
	}
	return &syscall.Credential{Uid: uid, Gid: gid, Groups: []uint32{gid}}, nil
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
	attached, err := attach(work.Mounts)
	release := sync.OnceFunc(func() { detach(work.Mounts[:attached]) })
	defer release()
	if err != nil {
		release()
		fail("mount", err)
		return
	}
	args := make([]string, len(work.Argv))
	for i, arg := range work.Argv {
		args[i] = string(arg)
	}
	env := make([]string, len(work.Env))
	for i, entry := range work.Env {
		env[i] = string(entry)
	}
	identity, err := credential(work.User)
	if err != nil {
		fail("user", err)
		return
	}
	seen := observe()
	path, shellStatus := lookPath(args[0], string(work.Cwd), env)
	if shellStatus != 0 {
		// The job ran and its command could not start, which a shell reports as the command's status.
		reason := map[int]string{126: "cannot execute", 127: "command not found"}[shellStatus]
		control.sendJSON('S', started{Observed: seen})
		_ = control.send('2', []byte(fmt.Sprintf("fabric: %s: %s\n", args[0], reason)))
		release()
		control.sendJSON('X', map[string]any{"wallMs": 0, "userMs": 0, "systemMs": 0, "exitCode": shellStatus})
		return
	}
	stdout, stdoutWriter, _ := os.Pipe()
	stderr, stderrWriter, _ := os.Pipe()
	command := &exec.Cmd{Path: path, Args: args, Env: env, Dir: string(work.Cwd), Stdout: stdoutWriter, Stderr: stderrWriter,
		SysProcAttr: &syscall.SysProcAttr{Setsid: true, Credential: identity}}
	var stdin *os.File
	if work.Stdin {
		var reader *os.File
		reader, stdin, _ = os.Pipe()
		command.Stdin = reader
		defer reader.Close()
	}
	begun := time.Now()
	err = command.Start()
	stdoutWriter.Close()
	stderrWriter.Close()
	if err != nil {
		fail("exec", err)
		return
	}
	control.sendJSON('S', started{Pid: command.Process.Pid, Observed: seen})

	var streams sync.WaitGroup
	for kind, stream := range map[byte]*os.File{'1': stdout, '2': stderr} {
		streams.Add(1)
		go func() {
			defer streams.Done()
			buffer := make([]byte, chunk)
			for {
				n, err := stream.Read(buffer)
				if n > 0 && control.send(kind, buffer[:n]) != nil {
					return
				}
				if err != nil {
					return
				}
			}
		}()
	}
	go func() {
		for {
			kind, payload, err := control.receive()
			if err != nil {
				return
			}
			switch {
			case stdin == nil:
			case kind == 'I':
				// A command that stopped reading gives EPIPE; the rest is dropped.
				_, _ = stdin.Write(payload)
			case kind == 'E':
				stdin.Close()
			}
		}
	}()

	status, usage, err := reap(command.Process.Pid)
	wallMs := float64(time.Since(begun).Microseconds()) / 1000
	// The machine exists for this command. Whatever it left running holds the
	// output pipes open, so end it and then drain what was already written.
	_ = syscall.Kill(-1, syscall.SIGKILL)
	streams.Wait()
	release()
	if err != nil {
		fail("wait", err)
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
	control, err := openControl()
	if err != nil {
		logf("control channel: %v", err)
		return
	}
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
