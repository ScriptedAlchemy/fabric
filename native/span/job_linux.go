package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
)

// jobPath is where every native member finds the job launcher. An exec of it can be placed on any member, because the
// path exists on all of them and names no private storage.
const jobPath = "/usr/local/bin/fabric-job"

const jobUsage = `usage: fabric-job [--memory-mib N] [--pids N] [--user USER] [--bind SRC:DST[:ro]]... [--cwd DIR] -- COMMAND [ARG ...]

Runs COMMAND apart from the other jobs in this guest. It gets its own processes, IPC and network ports and a private
writable copy of the whole guest image, on this machine's disk. All of it is removed when COMMAND ends, along
with everything COMMAND started. The guest's other mounts are not there unless --bind names them.

  --memory-mib N       memory the job may use, page cache it can drop included; past it only this job is killed
  --pids N             processes and threads the job may have at once
  --user USER          NAME, UID, NAME:GID or UID:GID; default runner. Root can reach the machine's disk, so give it
                       to trusted jobs only
  --bind SRC:DST[:ro]  a file or directory of the guest, or of one of its mounts, at DST; repeatable
  --cwd DIR            where COMMAND starts; default the home directory`

type jobBind struct {
	Source   string `json:"source"`
	Target   string `json:"target"`
	ReadOnly bool   `json:"readOnly,omitempty"`
}

type jobSpec struct {
	MemoryMiB int       `json:"memoryMiB,omitempty"`
	Pids      int       `json:"pids,omitempty"`
	User      string    `json:"user"`
	Binds     []jobBind `json:"binds,omitempty"`
	Cwd       string    `json:"cwd,omitempty"`
	Command   []string  `json:"command"`
	// Dir is the job's directory, set once it exists.
	Dir string `json:"dir,omitempty"`
}

func parseJob(args []string) (jobSpec, error) {
	var spec jobSpec
	flags := flag.NewFlagSet("fabric-job", flag.ContinueOnError)
	flags.SetOutput(new(strings.Builder))
	flags.IntVar(&spec.MemoryMiB, "memory-mib", 0, "")
	flags.IntVar(&spec.Pids, "pids", 0, "")
	flags.StringVar(&spec.User, "user", "runner", "")
	flags.StringVar(&spec.Cwd, "cwd", "", "")
	flags.Func("bind", "", func(value string) error {
		parts := strings.Split(value, ":")
		readOnly := len(parts) == 3 && parts[2] == "ro"
		if len(parts) != 2 && !readOnly || !filepath.IsAbs(parts[0]) || !filepath.IsAbs(parts[1]) || filepath.Clean(parts[1]) == "/" {
			return errors.New("needs SRC:DST or SRC:DST:ro with absolute paths, and DST below /")
		}
		spec.Binds = append(spec.Binds, jobBind{filepath.Clean(parts[0]), filepath.Clean(parts[1]), readOnly})
		return nil
	})
	if err := flags.Parse(args); err != nil {
		return spec, err
	}
	spec.Command = flags.Args()
	if len(spec.Command) == 0 {
		return spec, errors.New("name a command after --")
	}
	if spec.MemoryMiB < 0 || spec.Pids < 0 {
		return spec, errors.New("--memory-mib and --pids must be positive")
	}
	if spec.Cwd != "" && !filepath.IsAbs(spec.Cwd) {
		return spec, errors.New("--cwd needs an absolute directory")
	}
	return spec, nil
}

func jobFailed(err error) int {
	fmt.Fprintln(os.Stderr, "fabric-job:", err)
	return 125
}

// runJob limits the cgroup this process was placed in, then continues as jobKeeper in a mount namespace of its own.
func runJob(args []string) int {
	spec, err := parseJob(args)
	if err != nil {
		fmt.Fprintf(os.Stderr, "fabric-job: %v\n%s\n", err, jobUsage)
		return 2
	}
	if _, err := lookupUser(spec.User); err != nil {
		return jobFailed(err)
	}
	if os.Getuid() != 0 {
		return jobFailed(errors.New("needs root to separate the job from the others"))
	}
	if err := limitCgroup(spec); err != nil {
		return jobFailed(err)
	}
	// The exec below keeps the namespace of the thread that makes it.
	runtime.LockOSThread()
	if err := syscall.Unshare(syscall.CLONE_NEWNS); err != nil {
		return jobFailed(fmt.Errorf("unshare mounts: %w", err))
	}
	return jobFailed(execJobStage("keep", spec))
}

func jobStageArgs(stage string, spec jobSpec) []string {
	encoded, _ := json.Marshal(spec)
	return []string{"fabric-job", "__" + stage, string(encoded)}
}

func execJobStage(stage string, spec jobSpec) error {
	return syscall.Exec("/proc/self/exe", jobStageArgs(stage, spec), os.Environ())
}

func ownCgroup() (string, error) {
	self, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		return "", err
	}
	own, ok := strings.CutPrefix(strings.TrimSpace(string(self)), "0::")
	if !ok {
		return "", errors.New("cgroup v2 is unavailable")
	}
	return filepath.Join("/sys/fs/cgroup", own), nil
}

func limitCgroup(spec jobSpec) error {
	if spec.MemoryMiB == 0 && spec.Pids == 0 {
		return nil
	}
	dir, err := ownCgroup()
	if err != nil {
		return err
	}
	set := func(file, value string) error { return os.WriteFile(filepath.Join(dir, file), []byte(value), 0) }
	if spec.MemoryMiB > 0 {
		if err := set("memory.max", strconv.Itoa(spec.MemoryMiB)+"M"); err != nil {
			return fmt.Errorf("limit memory: %w", err)
		}
		// A job that runs out ends whole, not with one process missing.
		if err := set("memory.oom.group", "1"); err != nil {
			return fmt.Errorf("limit memory: %w", err)
		}
		if err := set("memory.swap.max", "0"); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("limit swap: %w", err)
		}
	}
	if spec.Pids > 0 {
		if err := set("pids.max", strconv.Itoa(spec.Pids)); err != nil {
			return fmt.Errorf("limit processes: %w", err)
		}
	}
	return nil
}

// diskDevice is this guest's block device with that serial.
func diskDevice(serial string) (string, error) {
	paths, _ := filepath.Glob("/sys/block/vd*/serial")
	for _, path := range paths {
		if found, err := os.ReadFile(path); err == nil && strings.TrimSpace(string(found)) == serial {
			return "/dev/" + filepath.Base(filepath.Dir(path)), nil
		}
	}
	return "", fmt.Errorf("this guest has no %s disk; a job needs a native guest with an image", serial)
}

// jobKeeper holds the job's directory for as long as the job runs. It mounts the guest's disks themselves, because the
// guest's own root is an overlay of them, and an overlay cannot hold another one's writable layer.
func jobKeeper(spec jobSpec) int {
	if err := syscall.Mount("", "/", "", syscall.MS_REC|syscall.MS_PRIVATE, ""); err != nil {
		return jobFailed(fmt.Errorf("make mounts private: %w", err))
	}
	work, err := diskDevice("fabric-work")
	if err != nil {
		return jobFailed(err)
	}
	if err := syscall.Mount(work, localScratch, "ext4", syscall.MS_NOATIME, "nodiscard"); err != nil {
		return jobFailed(fmt.Errorf("mount the work disk: %w", err))
	}
	jobs := filepath.Join(localScratch, "fabric-jobs")
	if err := os.MkdirAll(jobs, 0o700); err != nil {
		return jobFailed(err)
	}
	reapJobs(jobs)
	dir, lock, err := newJobDir(jobs)
	if err != nil {
		return jobFailed(err)
	}
	defer lock.Close()
	defer os.RemoveAll(dir)
	spec.Dir = dir

	runtime.LockOSThread() // The network, and Pdeathsig below, belong to the thread that starts the child.
	if err := enterJobNetwork(); err != nil {
		return jobFailed(fmt.Errorf("give the job a network: %w", err))
	}
	child := exec.Command("/proc/self/exe")
	child.Args = jobStageArgs("init", spec)
	child.Stdin, child.Stdout, child.Stderr = os.Stdin, os.Stdout, os.Stderr
	child.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL,
		Cloneflags: syscall.CLONE_NEWNS | syscall.CLONE_NEWPID | syscall.CLONE_NEWIPC}
	return superviseJob(child, func(signal os.Signal) { child.Process.Signal(signal) })
}

const jobPrefix = "job-"

func newJobDir(jobs string) (string, *os.File, error) {
	dir, err := os.MkdirTemp(jobs, jobPrefix)
	if err != nil {
		return "", nil, err
	}
	lock, err := os.Open(dir)
	if err == nil {
		err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	}
	if err != nil {
		os.RemoveAll(dir)
		return "", nil, fmt.Errorf("lock %s: %w", dir, err)
	}
	return dir, lock, nil
}

// reapJobs removes what jobs left whose keeper was killed. A running job's keeper holds its directory's lock.
func reapJobs(jobs string) {
	entries, _ := os.ReadDir(jobs)
	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), jobPrefix) || !entry.IsDir() {
			continue
		}
		path := filepath.Join(jobs, entry.Name())
		dir, err := os.Open(path)
		if err != nil {
			continue
		}
		// A directory another launcher made this instant is empty and not locked yet.
		names, _ := dir.Readdirnames(1)
		if len(names) != 0 && syscall.Flock(int(dir.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) == nil {
			os.RemoveAll(path)
		}
		dir.Close()
	}
}

// superviseJob starts child, passes on signals and returns its exit status, 128 plus the signal that ended it.
func superviseJob(child *exec.Cmd, forward func(os.Signal)) int {
	signals := make(chan os.Signal, 8)
	signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP, syscall.SIGQUIT, syscall.SIGUSR1, syscall.SIGUSR2)
	defer signal.Stop(signals)
	if err := child.Start(); err != nil {
		status := jobFailed(err)
		if errors.Is(err, os.ErrNotExist) {
			return 127
		}
		if errors.Is(err, os.ErrPermission) {
			return 126
		}
		return status
	}
	ended := make(chan struct{})
	go func() {
		for {
			select {
			case received := <-signals:
				forward(received)
			case <-ended:
				return
			}
		}
	}()
	child.Wait()
	close(ended)
	status := child.ProcessState.Sys().(syscall.WaitStatus)
	if status.Signaled() {
		return 128 + int(status.Signal())
	}
	return status.ExitStatus()
}

// jobInit is the first process of the job's PID namespace. The kernel ends whatever is left there when it exits.
func jobInit(spec jobSpec) int {
	user, err := lookupUser(spec.User)
	if err != nil {
		return jobFailed(err)
	}
	if err := enterJobRoot(spec); err != nil {
		return jobFailed(err)
	}
	// Tools raise their own soft limit only up to the hard one.
	files := syscall.Rlimit{Cur: 65536, Max: 65536}
	if err := syscall.Setrlimit(syscall.RLIMIT_NOFILE, &files); err != nil {
		return jobFailed(fmt.Errorf("raise the open file limit: %w", err))
	}
	runtime.LockOSThread()
	const setNoNewPrivs = 38
	if _, _, errno := syscall.RawSyscall6(syscall.SYS_PRCTL, setNoNewPrivs, 1, 0, 0, 0, 0); errno != 0 {
		return jobFailed(fmt.Errorf("no new privileges: %w", errno))
	}
	os.Setenv("HOME", user.home)
	os.Unsetenv("TMPDIR")
	child := exec.Command(spec.Command[0], spec.Command[1:]...)
	child.Stdin, child.Stdout, child.Stderr = os.Stdin, os.Stdout, os.Stderr
	child.Dir = spec.Cwd
	if child.Dir == "" {
		child.Dir = user.home
	}
	child.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Credential: user.cred}
	return superviseJob(child, func(signal os.Signal) { syscall.Kill(-child.Process.Pid, signal.(syscall.Signal)) })
}

// jobDevices are the device nodes a job sees. The guest's disks are not among them.
var jobDevices = []string{"null", "zero", "full", "random", "urandom", "tty", "fuse"}

// enterJobRoot makes a writable copy of the guest's image the root of this mount namespace and drops every other mount.
func enterJobRoot(spec jobSpec) error {
	image, err := diskDevice("fabric-root")
	if err != nil {
		return err
	}
	lower, upper, work, root := filepath.Join(spec.Dir, "image"), filepath.Join(spec.Dir, "upper"), filepath.Join(spec.Dir, "work"), filepath.Join(spec.Dir, "root")
	for _, dir := range []string{lower, upper, work, root} {
		if err := os.Mkdir(dir, 0o755); err != nil {
			return err
		}
	}
	if err := syscall.Mount(image, lower, "ext4", syscall.MS_RDONLY|syscall.MS_NOATIME, ""); err != nil {
		return fmt.Errorf("mount the guest image: %w", err)
	}
	// The job's files go when it ends, so nothing needs to reach the disk. Without volatile, unmounting writes back
	// the whole work disk.
	if err := syscall.Mount("overlay", root, "overlay", 0, "lowerdir="+lower+",upperdir="+upper+",workdir="+work+",volatile"); err != nil {
		return fmt.Errorf("mount the job's root: %w", err)
	}
	at := func(path string) string { return filepath.Join(root, path) }
	for _, dir := range []string{"/proc", "/sys", "/dev", "/run", "/tmp", "/var/tmp"} {
		if err := os.MkdirAll(at(dir), 0o755); err != nil {
			return err
		}
	}
	for _, dir := range []string{"/tmp", "/var/tmp"} {
		if err := os.Chmod(at(dir), 0o777|os.ModeSticky); err != nil {
			return err
		}
	}
	const quiet = syscall.MS_NOSUID | syscall.MS_NOEXEC
	if err := syscall.Mount("proc", at("/proc"), "proc", quiet|syscall.MS_NODEV, ""); err != nil {
		return fmt.Errorf("mount /proc: %w", err)
	}
	if err := bindJobPath("/sys", at("/sys"), true); err != nil {
		return err
	}
	if err := syscall.Mount("tmpfs", at("/dev"), "tmpfs", quiet, "mode=755"); err != nil {
		return fmt.Errorf("mount /dev: %w", err)
	}
	for _, name := range jobDevices {
		if _, err := os.Stat("/dev/" + name); errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err := bindJobPath("/dev/"+name, at("/dev/"+name), false); err != nil {
			return err
		}
	}
	for name, target := range map[string]string{"fd": "/proc/self/fd", "stdin": "fd/0", "stdout": "fd/1", "stderr": "fd/2", "ptmx": "pts/ptmx"} {
		if err := os.Symlink(target, at("/dev/"+name)); err != nil {
			return err
		}
	}
	for dir, mount := range map[string][2]string{"/dev/pts": {"devpts", "newinstance,ptmxmode=0666,mode=0620"}, "/dev/shm": {"tmpfs", "mode=1777"}} {
		if err := os.Mkdir(at(dir), 0o755); err != nil {
			return err
		}
		if err := syscall.Mount(mount[0], at(dir), mount[0], quiet, mount[1]); err != nil {
			return fmt.Errorf("mount %s: %w", dir, err)
		}
	}
	binds := spec.Binds
	// The guest's resolver and hosts are not in its image.
	for _, path := range []string{"/etc/resolv.conf", "/etc/hosts"} {
		if _, err := os.Stat(path); err == nil {
			binds = append([]jobBind{{path, path, true}}, binds...)
		}
	}
	for _, bind := range binds {
		if err := bindJobPath(bind.Source, at(bind.Target), bind.ReadOnly); err != nil {
			return err
		}
	}
	// The old root goes with every mount that is not under the new one.
	if err := os.Chdir(root); err != nil {
		return err
	}
	if err := syscall.PivotRoot(".", "."); err != nil {
		return fmt.Errorf("enter the job's root: %w", err)
	}
	if err := syscall.Unmount(".", syscall.MNT_DETACH); err != nil {
		return fmt.Errorf("leave the guest's root: %w", err)
	}
	return os.Chdir("/")
}

// bindJobPath shows source at target, which it creates.
func bindJobPath(source, target string, readOnly bool) error {
	info, err := os.Stat(source)
	if err != nil {
		return err
	}
	if info.IsDir() {
		err = os.MkdirAll(target, 0o755)
	} else if err = os.MkdirAll(filepath.Dir(target), 0o755); err == nil {
		var file *os.File
		if file, err = os.OpenFile(target, os.O_CREATE|os.O_RDONLY, 0o644); err == nil {
			file.Close()
		}
	}
	if err != nil {
		return err
	}
	if err := syscall.Mount(source, target, "", syscall.MS_BIND|syscall.MS_REC, ""); err != nil {
		return fmt.Errorf("bind %s: %w", source, err)
	}
	if readOnly {
		if err := syscall.Mount("", target, "", syscall.MS_REMOUNT|syscall.MS_BIND|syscall.MS_RDONLY, ""); err != nil {
			return fmt.Errorf("make %s read-only: %w", target, err)
		}
	}
	return nil
}

// runJobCommand runs the launcher or the stage of it that os.Args names.
func runJobCommand(args []string) int {
	if len(args) == 2 && (args[0] == "__keep" || args[0] == "__init") {
		var spec jobSpec
		if err := json.Unmarshal([]byte(args[1]), &spec); err != nil {
			return jobFailed(err)
		}
		if args[0] == "__keep" {
			return jobKeeper(spec)
		}
		return jobInit(spec)
	}
	return runJob(args)
}
