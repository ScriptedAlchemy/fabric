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
	"slices"
	"strconv"
	"strings"
	"syscall"
)

// jobPath is where every native member finds the job launcher. An exec of it can be placed on any member, because the
// path exists on all of them and names no private storage.
const jobPath = "/usr/local/bin/fabric-job"

const jobUsage = `usage: fabric-job [--memory-mib N] [--pids N] [--user USER] [--overlay DIR]... [--cwd DIR] -- COMMAND [ARG ...]

Runs COMMAND apart from the other jobs in this guest. It gets its own processes, IPC, /tmp, /var/tmp, /dev/shm and a
writable copy of its home directory on this machine's disk. All of it is removed when COMMAND ends, along with
everything COMMAND started.

  --memory-mib N  memory the job may use, page cache it can drop included; past it only this job is killed
  --pids N        processes and threads the job may have at once
  --user USER     NAME, UID, NAME:GID or UID:GID, never root; default runner
  --overlay DIR   a writable private layer over DIR, such as a shared download cache; repeatable
  --cwd DIR       where COMMAND starts; default the home directory`

type jobSpec struct {
	MemoryMiB int      `json:"memoryMiB,omitempty"`
	Pids      int      `json:"pids,omitempty"`
	User      string   `json:"user"`
	Overlays  []string `json:"overlays,omitempty"`
	Cwd       string   `json:"cwd,omitempty"`
	Command   []string `json:"command"`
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
	flags.Func("overlay", "", func(dir string) error {
		if !filepath.IsAbs(dir) || filepath.Clean(dir) == "/" || strings.ContainsAny(dir, ":,\\") {
			return errors.New("needs an absolute directory below / without a colon, comma or backslash")
		}
		spec.Overlays = append(spec.Overlays, filepath.Clean(dir))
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
	user, err := lookupUser(spec.User)
	if err != nil {
		return jobFailed(err)
	}
	if user.cred == nil || user.cred.Uid == 0 {
		return jobFailed(errors.New("a job cannot run as root, because root could reach the other jobs"))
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

// workDevice is the block device of this guest's private work disk, or "" without one.
func workDevice() string {
	serials, _ := filepath.Glob("/sys/block/vd*/serial")
	for _, path := range serials {
		if serial, err := os.ReadFile(path); err == nil && strings.TrimSpace(string(serial)) == "fabric-work" {
			return "/dev/" + filepath.Base(filepath.Dir(path))
		}
	}
	return ""
}

// jobKeeper holds the job's directory for as long as the job runs. It sees the work disk itself instead of the overlay
// the guest's root puts over it, because an overlay cannot hold another overlay's writable layer.
func jobKeeper(spec jobSpec) int {
	if err := syscall.Mount("", "/", "", syscall.MS_REC|syscall.MS_PRIVATE, ""); err != nil {
		return jobFailed(fmt.Errorf("make mounts private: %w", err))
	}
	jobs := localScratch
	if device := workDevice(); device != "" {
		if err := syscall.Mount(device, localScratch, "ext4", syscall.MS_NOATIME, "nodiscard"); err != nil {
			return jobFailed(fmt.Errorf("mount the work disk: %w", err))
		}
		jobs = filepath.Join(localScratch, "fabric-jobs")
		if err := os.MkdirAll(jobs, 0o700); err != nil {
			return jobFailed(err)
		}
	}
	reapJobs(jobs)
	dir, lock, err := newJobDir(jobs)
	if err != nil {
		return jobFailed(err)
	}
	defer lock.Close()
	defer os.RemoveAll(dir)
	spec.Dir = dir

	child := exec.Command("/proc/self/exe")
	child.Args = jobStageArgs("init", spec)
	child.Stdin, child.Stdout, child.Stderr = os.Stdin, os.Stdout, os.Stderr
	child.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL,
		Cloneflags: syscall.CLONE_NEWNS | syscall.CLONE_NEWPID | syscall.CLONE_NEWIPC}
	runtime.LockOSThread() // Pdeathsig follows the thread that starts the child.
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
	if err := mountJob(spec, user); err != nil {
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

func mountJob(spec jobSpec, user account) error {
	if err := syscall.Mount("proc", "/proc", "proc", syscall.MS_NOSUID|syscall.MS_NODEV|syscall.MS_NOEXEC, ""); err != nil {
		return fmt.Errorf("mount /proc: %w", err)
	}
	overlays := spec.Overlays
	if user.home != "/" && !slices.Contains(overlays, user.home) {
		overlays = append([]string{user.home}, overlays...)
	}
	for i, dir := range overlays {
		if err := overlayJobDir(filepath.Join(spec.Dir, "layer"+strconv.Itoa(i)), dir); err != nil {
			return err
		}
	}
	for name, dir := range map[string]string{"tmp": "/tmp", "var-tmp": "/var/tmp"} {
		source := filepath.Join(spec.Dir, name)
		if err := os.Mkdir(source, 0o700); err != nil {
			return err
		}
		if err := os.Chmod(source, 0o777|os.ModeSticky); err != nil {
			return err
		}
		if err := syscall.Mount(source, dir, "", syscall.MS_BIND, ""); err != nil {
			return fmt.Errorf("bind %s: %w", dir, err)
		}
	}
	if err := syscall.Mount("tmpfs", "/dev/shm", "tmpfs", syscall.MS_NOSUID|syscall.MS_NODEV, "mode=1777"); err != nil {
		return fmt.Errorf("mount /dev/shm: %w", err)
	}
	// The directories of the other jobs are under here. The mounts above keep this job's own ones reachable.
	if err := syscall.Mount("tmpfs", localScratch, "tmpfs", syscall.MS_RDONLY|syscall.MS_NOSUID|syscall.MS_NODEV, "mode=555"); err != nil {
		return fmt.Errorf("hide %s: %w", localScratch, err)
	}
	return nil
}

// overlayJobDir puts a private writable layer over dir. The layer's root takes the owner and mode of dir.
func overlayJobDir(layer, dir string) error {
	info, err := os.Stat(dir)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("%s is not a directory", dir)
	}
	upper, work := filepath.Join(layer, "upper"), filepath.Join(layer, "work")
	for _, path := range []string{upper, work} {
		if err := os.MkdirAll(path, 0o700); err != nil {
			return err
		}
	}
	owner := info.Sys().(*syscall.Stat_t)
	if err := os.Chown(upper, int(owner.Uid), int(owner.Gid)); err != nil {
		return err
	}
	if err := os.Chmod(upper, info.Mode()); err != nil {
		return err
	}
	if err := syscall.Mount("overlay", dir, "overlay", syscall.MS_NOSUID|syscall.MS_NODEV,
		"lowerdir="+dir+",upperdir="+upper+",workdir="+work); err != nil {
		return fmt.Errorf("overlay %s: %w", dir, err)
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
