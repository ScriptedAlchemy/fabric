package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math/rand/v2"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"unsafe"
)

// jobPath is where every native member finds the job launcher. An exec of it can be placed on any member, because the
// path exists on all of them and names no private storage.
const jobPath = "/usr/local/bin/fabric-job"

const jobUsage = `usage: fabric-job --memory-mib N [--cpus N] [--pids N] [--user USER] [--bind SRC:DST[:ro]]... [--disk DIR]... [--cwd DIR] [--isolated]
                  [--layers DIR --base ID --project DIR --setup SCRIPT [--setup-file FILE]...] -- COMMAND [ARG ...]

Runs COMMAND apart from the other jobs in this guest. It gets its own processes, IPC and network ports and a private
writable copy of the whole guest image, on this machine's disk. All of it is removed when COMMAND ends, along
with everything COMMAND started. The guest's other mounts are not there unless --bind names them. The job has its own
range of user IDs: its root has no power outside the job.

  --memory-mib N       memory the job may use, page cache it can drop included; past it only this job is killed
  --cpus N             run on N of the guest's cores, those the fewest jobs use, so tools plan their work for N;
                       default all of them
  --pids N             processes and threads the job may have at once; default 8192
  --user USER          NAME, UID, NAME:GID or UID:GID of the image; default runner
  --bind SRC:DST[:ro]  a file or directory of the guest, or of one of its mounts, at DST; repeatable
  --disk DIR           an empty directory of USER at DIR, directly on the work disk; repeatable. /tmp and /var/tmp are
                       like that already. The rest of the job's root is an overlay
  --cwd DIR            where COMMAND starts; default the home directory
  --isolated           give COMMAND only its own loopback, also in a guest with a network

A project's setup runs once, as root in a job of its own, and COMMAND starts on the image with what the setup changed.
  --setup SCRIPT       an executable of the project; it sees only itself and the files below, in /fabric/setup, and the network
  --setup-file FILE    a file of the project the setup depends on, such as a lockfile; repeatable
  --project DIR        the directory SCRIPT and FILE are in
  --base ID            identifies the guest's image; the same ID, script and files never run twice
  --layers DIR         where finished setups are kept, on storage that outlives this guest`

type jobBind struct {
	Source   string `json:"source"`
	Target   string `json:"target"`
	ReadOnly bool   `json:"readOnly,omitempty"`
}

type jobSpec struct {
	MemoryMiB int       `json:"memoryMiB,omitempty"`
	CPUs      int       `json:"cpus,omitempty"`
	Pids      int       `json:"pids,omitempty"`
	User      string    `json:"user"`
	Binds     []jobBind `json:"binds,omitempty"`
	Disks     []string  `json:"disks,omitempty"`
	Cwd       string    `json:"cwd,omitempty"`
	Isolated  bool      `json:"isolated,omitempty"`
	Command   []string  `json:"command"`
	Layer     layerSpec `json:"layer,omitzero"`
	// Setup marks the job that makes a layer. Tree is the unpacked layer a job starts from.
	Setup bool   `json:"setup,omitempty"`
	Tree  string `json:"tree,omitempty"`
	// Dir is the job's directory, set once it exists.
	Dir string `json:"dir,omitempty"`
}

func parseJob(args []string) (jobSpec, error) {
	var spec jobSpec
	flags := flag.NewFlagSet("fabric-job", flag.ContinueOnError)
	flags.SetOutput(new(strings.Builder))
	flags.IntVar(&spec.MemoryMiB, "memory-mib", 0, "")
	flags.IntVar(&spec.CPUs, "cpus", 0, "")
	flags.IntVar(&spec.Pids, "pids", 8192, "")
	flags.StringVar(&spec.User, "user", "runner", "")
	flags.StringVar(&spec.Cwd, "cwd", "", "")
	flags.BoolVar(&spec.Isolated, "isolated", false, "")
	flags.StringVar(&spec.Layer.Store, "layers", "", "")
	flags.StringVar(&spec.Layer.Base, "base", "", "")
	flags.StringVar(&spec.Layer.Project, "project", "", "")
	flags.StringVar(&spec.Layer.Script, "setup", "", "")
	flags.Func("setup-file", "", func(name string) error { spec.Layer.Files = append(spec.Layer.Files, name); return nil })
	flags.Func("bind", "", func(value string) error {
		parts := strings.Split(value, ":")
		readOnly := len(parts) == 3 && parts[2] == "ro"
		if len(parts) != 2 && !readOnly || !filepath.IsAbs(parts[0]) || !filepath.IsAbs(parts[1]) || filepath.Clean(parts[1]) == "/" {
			return errors.New("needs SRC:DST or SRC:DST:ro with absolute paths, and DST below /")
		}
		spec.Binds = append(spec.Binds, jobBind{filepath.Clean(parts[0]), filepath.Clean(parts[1]), readOnly})
		return nil
	})
	flags.Func("disk", "", func(dir string) error {
		if !filepath.IsAbs(dir) || filepath.Clean(dir) == "/" {
			return errors.New("needs an absolute directory below /")
		}
		spec.Disks = append(spec.Disks, filepath.Clean(dir))
		return nil
	})
	if err := flags.Parse(args); err != nil {
		return spec, err
	}
	spec.Command = flags.Args()
	if len(spec.Command) == 0 {
		return spec, errors.New("name a command after --")
	}
	// Without its own limit one job could take the whole guest's memory from the others.
	if spec.MemoryMiB <= 0 || spec.Pids <= 0 {
		return spec, errors.New("--memory-mib is required, and it and --pids must be positive")
	}
	if spec.CPUs < 0 {
		return spec, errors.New("--cpus must be positive")
	}
	if spec.Cwd != "" && !filepath.IsAbs(spec.Cwd) {
		return spec, errors.New("--cwd needs an absolute directory")
	}
	return spec, spec.Layer.check()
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
	if _, err := lookupUser(spec.User); err != nil && spec.Layer.Script == "" {
		return jobFailed(err)
	}
	if os.Getuid() != 0 {
		return jobFailed(errors.New("needs root to separate the job from the others"))
	}
	if err := limitCgroup(spec); err != nil {
		return jobFailed(err)
	}
	// Tools raise their own soft limit only up to the hard one.
	files := syscall.Rlimit{Cur: 65536, Max: 65536}
	if err := syscall.Setrlimit(syscall.RLIMIT_NOFILE, &files); err != nil {
		return jobFailed(fmt.Errorf("raise the open file limit: %w", err))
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
	dir, err := ownCgroup()
	if err != nil {
		return err
	}
	set := func(file, value string) error { return os.WriteFile(filepath.Join(dir, file), []byte(value), 0) }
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
	if err := set("pids.max", strconv.Itoa(spec.Pids)); err != nil {
		return fmt.Errorf("limit processes: %w", err)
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
	if err := os.MkdirAll(jobs, 0o711); err != nil {
		return jobFailed(err)
	}
	reapJobs(jobs)
	runtime.LockOSThread() // The network, and Pdeathsig below, belong to the thread that starts the child.
	// A setup downloads what an isolated job then uses, so the network it runs on is not always the job's.
	online := sync.OnceValue(enterJobNetwork)
	if spec.Layer.Script != "" {
		tree, used, err := useLayer(spec.Layer, filepath.Join(localScratch, "fabric-layers"), func(files []setupFile, output io.Writer) (string, func(), error) {
			if err := online(); err != nil {
				return "", nil, fmt.Errorf("give the setup a network: %w", err)
			}
			return runSetup(jobs, spec, files, output)
		})
		if err != nil {
			return jobFailed(err)
		}
		defer used.Close()
		spec.Tree = tree
	}
	network := online
	if spec.Isolated {
		network = enterLoopback
	}
	if err := network(); err != nil {
		return jobFailed(fmt.Errorf("give the job a network: %w", err))
	}
	dir, ids, lock, err := newJobDir(jobs)
	if err != nil {
		return jobFailed(err)
	}
	defer lock.Close()
	defer removeJob(dir)
	spec.Dir = dir

	user, err := layerUser(spec.Tree, spec.User)
	if err != nil {
		return jobFailed(err)
	}
	if err := prepareJob(spec, user.cred, ids); err != nil {
		return jobFailed(err)
	}
	if err := shareCPUs(jobs, dir, spec.CPUs); err != nil {
		return jobFailed(fmt.Errorf("choose the job's cores: %w", err))
	}
	child := initCommand(spec, ids)
	child.Stdin, child.Stdout, child.Stderr = os.Stdin, os.Stdout, os.Stderr
	code, _ := superviseInit(child)
	return code
}

// initCommand is the job's first process, in namespaces of its own.
func initCommand(spec jobSpec, ids jobIDs) *exec.Cmd {
	child := exec.Command("/proc/self/exe")
	child.Args = jobStageArgs("init", spec)
	child.SysProcAttr = ids.namespace(syscall.CLONE_NEWNS | syscall.CLONE_NEWPID | syscall.CLONE_NEWIPC)
	return child
}

// superviseInit returns the job's exit status and the last signal passed on to it.
func superviseInit(child *exec.Cmd) (code int, received os.Signal) {
	code = superviseJob(child, func(signal os.Signal) { received = signal; child.Process.Signal(signal) }, func() syscall.WaitStatus {
		child.Wait()
		return child.ProcessState.Sys().(syscall.WaitStatus)
	})
	return code, received
}

// shareCPUs moves the calling thread, and what it starts, to count of its cores. It takes those the fewest other jobs
// chose and notes its own choice for later ones. Without a count the job may use every core.
func shareCPUs(jobs, dir string, count int) error {
	var allowed [16]uint64
	size, _, errno := syscall.RawSyscall(syscall.SYS_SCHED_GETAFFINITY, 0, unsafe.Sizeof(allowed), uintptr(unsafe.Pointer(&allowed)))
	if errno != 0 {
		return errno
	}
	var cores []int
	for core := range len(allowed) * 64 {
		if allowed[core/64]&(1<<(core%64)) != 0 {
			cores = append(cores, core)
		}
	}
	if count == 0 || count >= len(cores) {
		return nil
	}
	// One launcher at a time reads the choices and adds its own.
	lock, err := os.Open(jobs)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	users := map[int]int{}
	notes, _ := filepath.Glob(filepath.Join(jobs, jobPrefix+"*", "cores"))
	for _, note := range notes {
		text, _ := os.ReadFile(note)
		for _, field := range strings.Fields(string(text)) {
			if core, err := strconv.Atoi(field); err == nil {
				users[core]++
			}
		}
	}
	slices.SortStableFunc(cores, func(a, b int) int { return users[a] - users[b] })
	clear(allowed[:])
	var note []string
	for _, core := range cores[:count] {
		allowed[core/64] |= 1 << (core % 64)
		note = append(note, strconv.Itoa(core))
	}
	if err := os.WriteFile(filepath.Join(dir, "cores"), []byte(strings.Join(note, " ")), 0o600); err != nil {
		return err
	}
	if _, _, errno := syscall.RawSyscall(syscall.SYS_SCHED_SETAFFINITY, 0, size, uintptr(unsafe.Pointer(&allowed))); errno != 0 {
		return errno
	}
	return nil
}

// jobIDs is the first of the 65,536 user and group IDs of one job. Inside the job they count from 0.
type jobIDs int

const idsPerJob = 1 << 16

// namespace starts a process as root of a user namespace with these IDs. It has no power over anything outside.
func (ids jobIDs) namespace(flags uintptr) *syscall.SysProcAttr {
	mapping := []syscall.SysProcIDMap{{ContainerID: 0, HostID: int(ids), Size: idsPerJob}}
	return &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL, Cloneflags: syscall.CLONE_NEWUSER | flags, UidMappings: mapping,
		GidMappings: mapping, GidMappingsEnableSetgroups: true, Credential: &syscall.Credential{}}
}

// asFileOwner runs do with file access as the job's root while keeping this process's capabilities. An overlay works on
// its layers with the identity that mounted it, and the guest's root has none in the job's range.
func (ids jobIDs) asFileOwner(do func() error) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	var header struct {
		version uint32
		pid     int32
	}
	header.version = 0x20080522
	var held [2]struct{ effective, permitted, inheritable uint32 }
	capabilities := func(call uintptr) error {
		if _, _, errno := syscall.RawSyscall(call, uintptr(unsafe.Pointer(&header)), uintptr(unsafe.Pointer(&held)), 0); errno != 0 {
			return errno
		}
		return nil
	}
	if err := capabilities(syscall.SYS_CAPGET); err != nil {
		return err
	}
	identity := func(id int) {
		syscall.RawSyscall(syscall.SYS_SETFSGID, uintptr(id), 0, 0)
		syscall.RawSyscall(syscall.SYS_SETFSUID, uintptr(id), 0, 0)
	}
	identity(int(ids))
	defer identity(0)
	// Leaving file user 0 drops the file capabilities.
	if err := capabilities(syscall.SYS_CAPSET); err != nil {
		return err
	}
	return do()
}

// prepareJob builds what only the guest's root can: the job's writable image, its directories and the binds, all under
// the job's directory. Files keep the image's owners on disk and show the job's IDs to it.
func prepareJob(spec jobSpec, cred *syscall.Credential, ids jobIDs) error {
	image, err := diskDevice("fabric-root")
	if err != nil {
		return err
	}
	at := func(name string) string { return filepath.Join(spec.Dir, name) }
	for _, name := range []string{"raw", "image", "store", "store/upper", "store/work", "root", "sys", "binds", "layer"} {
		if err := os.Mkdir(at(name), 0o755); err != nil {
			return err
		}
	}
	for i := range len(spec.Disks) + 2 { // /tmp, /var/tmp and the ones asked for
		dir := at("store/disk" + strconv.Itoa(i))
		if err := os.Mkdir(dir, 0o755); err != nil {
			return err
		}
		if i < 2 {
			err = os.Chmod(dir, 0o777|os.ModeSticky)
		} else {
			err = os.Chown(dir, int(cred.Uid), int(cred.Gid))
		}
		if err != nil {
			return err
		}
	}
	if err := syscall.Mount(image, at("raw"), "ext4", syscall.MS_RDONLY|syscall.MS_NOATIME, ""); err != nil {
		return fmt.Errorf("mount the guest image: %w", err)
	}
	// The kernel takes the mapping from a user namespace, which needs a process to exist.
	holder := exec.Command("/proc/self/exe")
	holder.Args = []string{"fabric-job", "__hold"}
	holder.SysProcAttr = ids.namespace(0)
	input, err := holder.StdinPipe()
	if err != nil {
		return err
	}
	if err := holder.Start(); err != nil {
		return fmt.Errorf("make the job's user namespace: %w", err)
	}
	defer holder.Wait()
	defer input.Close()
	namespace, err := os.Open(fmt.Sprintf("/proc/%d/ns/user", holder.Process.Pid))
	if err != nil {
		return err
	}
	defer namespace.Close()
	mapped, lower := [][2]string{{at("raw"), at("image")}, {at("store"), at("store")}}, at("image")
	if spec.Tree != "" {
		mapped, lower = append(mapped, [2]string{spec.Tree, at("layer")}), at("layer")+":"+lower
	}
	for _, layer := range mapped {
		if err := mountWithIDs(layer[0], layer[1], namespace); err != nil {
			return fmt.Errorf("map the owners of the job's files: %w", err)
		}
	}
	// The job's files go when it ends, so nothing needs to reach the disk. Without volatile, unmounting writes back
	// the whole work disk.
	if err := ids.asFileOwner(func() error {
		return syscall.Mount("overlay", at("root"), "overlay", 0,
			// A layer is read without this mount, so its upper directory must hold whole files at their own paths.
			"lowerdir="+lower+",upperdir="+at("store/upper")+",workdir="+at("store/work")+",volatile,redirect_dir=off,metacopy=off")
	}); err != nil {
		return fmt.Errorf("mount the job's root: %w", err)
	}
	if err := bindJobPath("/sys", at("sys"), true); err != nil {
		return err
	}
	for i, bind := range spec.Binds {
		if err := bindJobPath(bind.Source, at("binds/"+strconv.Itoa(i)), bind.ReadOnly); err != nil {
			return err
		}
	}
	// The job opens /dev/stdout and the like as its own user.
	for _, file := range []*os.File{os.Stdin, os.Stdout, os.Stderr} {
		if info, err := file.Stat(); err == nil && info.Mode()&os.ModeNamedPipe != 0 {
			file.Chown(int(ids)+int(cred.Uid), int(ids)+int(cred.Gid))
		}
	}
	return os.Chown(spec.Dir, int(ids), int(ids))
}

// removeJob deletes a job's directory once its mounts are off it.
func removeJob(dir string) {
	binds, _ := filepath.Glob(filepath.Join(dir, "binds", "*"))
	for _, name := range []string{"root", "store", "layer", "image", "raw", "sys"} {
		binds = append(binds, filepath.Join(dir, name))
	}
	for _, path := range binds {
		// A bind that is still mounted would lead the removal into files that are not the job's.
		if err := syscall.Unmount(path, syscall.MNT_DETACH); err != nil && err != syscall.EINVAL && err != syscall.ENOENT {
			fmt.Fprintln(os.Stderr, "fabric-job: left", dir, "behind:", err)
			return
		}
	}
	os.RemoveAll(dir)
}

const jobPrefix = "job-"

// newJobDir makes and locks a job's directory. Its number is the job's own range of user IDs.
func newJobDir(jobs string) (string, jobIDs, *os.File, error) {
	const count = 30_000
	for i, start := 0, rand.IntN(count); i < count; i++ {
		number := 1 + (start+i)%count
		dir := filepath.Join(jobs, jobPrefix+strconv.Itoa(number))
		if err := os.Mkdir(dir, 0o700); errors.Is(err, os.ErrExist) {
			continue
		} else if err != nil {
			return "", 0, nil, err
		}
		lock, err := os.Open(dir)
		if err == nil {
			err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		}
		if err != nil {
			os.Remove(dir)
			return "", 0, nil, fmt.Errorf("lock %s: %w", dir, err)
		}
		return dir, jobIDs(number * idsPerJob), lock, nil
	}
	return "", 0, nil, errors.New("this guest has no user IDs left for another job")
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
func superviseJob(child *exec.Cmd, forward func(os.Signal), wait func() syscall.WaitStatus) int {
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
	status := wait()
	close(ended)
	if status.Signaled() {
		return 128 + int(status.Signal())
	}
	return status.ExitStatus()
}

// jobInit is the first process of the job's PID namespace, as root of the job's user namespace. The kernel ends whatever
// is left there when it exits.
func jobInit(spec jobSpec) int {
	runtime.LockOSThread()
	// A keyring inherited from the guest would be common to all jobs.
	const joinSessionKeyring = 1
	if _, _, errno := syscall.RawSyscall(syscall.SYS_KEYCTL, joinSessionKeyring, 0, 0); errno != 0 && errno != syscall.ENOSYS {
		return jobFailed(fmt.Errorf("make a session keyring: %w", errno))
	}
	if err := enterJobRoot(spec); err != nil {
		return jobFailed(err)
	}
	user, err := lookupUser(spec.User)
	if err != nil {
		return jobFailed(err)
	}
	const setNoNewPrivs = 38
	if _, _, errno := syscall.RawSyscall6(syscall.SYS_PRCTL, setNoNewPrivs, 1, 0, 0, 0, 0); errno != 0 {
		return jobFailed(fmt.Errorf("no new privileges: %w", errno))
	}
	os.Setenv("HOME", user.home)
	os.Unsetenv("TMPDIR")
	if spec.Tree != "" || spec.Setup {
		loadEnvironment()
	}
	if spec.Setup {
		// Whatever the job that asked for the setup had open stays with that job.
		const closeRange, closeOnExec = 436, 4
		if _, _, errno := syscall.RawSyscall(closeRange, 3, uintptr(^uint32(0)), closeOnExec); errno != 0 {
			return jobFailed(fmt.Errorf("close inherited files: %w", errno))
		}
	}
	child := exec.Command(spec.Command[0], spec.Command[1:]...)
	child.Stdin, child.Stdout, child.Stderr = os.Stdin, os.Stdout, os.Stderr
	child.Dir = spec.Cwd
	if child.Dir == "" {
		child.Dir = user.home
	}
	child.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Credential: user.cred}
	return superviseJob(child, func(signal os.Signal) { syscall.Kill(-child.Process.Pid, signal.(syscall.Signal)) }, func() syscall.WaitStatus {
		// The first process of a PID namespace inherits every orphan and must collect it when it ends.
		for {
			var status syscall.WaitStatus
			if pid, err := syscall.Wait4(-1, &status, 0, nil); pid == child.Process.Pid {
				return status
			} else if err != nil && err != syscall.EINTR {
				// The command cannot be gone without its status having been collected here.
				jobFailed(fmt.Errorf("wait for the command: %w", err))
				return syscall.WaitStatus(125 << 8)
			}
		}
	})
}

// jobDevices are the device nodes a job sees. The guest's disks are not among them.
var jobDevices = []string{"null", "zero", "full", "random", "urandom", "tty", "fuse"}

// enterJobRoot completes the job's root and makes it the only thing this mount namespace shows.
func enterJobRoot(spec jobSpec) error {
	root := filepath.Join(spec.Dir, "root")
	// Mounts that came from the guest's namespace are locked. A bind of the root on itself can be entered.
	if err := syscall.Mount(root, root, "", syscall.MS_BIND|syscall.MS_REC, ""); err != nil {
		return fmt.Errorf("bind the job's root: %w", err)
	}
	at := func(path string) string { return filepath.Join(root, path) }
	for _, dir := range []string{"/proc", "/dev", "/run"} {
		if err := os.MkdirAll(at(dir), 0o755); err != nil {
			return err
		}
	}
	const quiet = syscall.MS_NOSUID | syscall.MS_NOEXEC
	if err := syscall.Mount("proc", at("/proc"), "proc", quiet|syscall.MS_NODEV, ""); err != nil {
		return fmt.Errorf("mount /proc: %w", err)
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
	// Programs take this for the machine's identity. The image has none, and the boot ID names this guest.
	if id, err := os.ReadFile("/proc/sys/kernel/random/boot_id"); err == nil {
		if err := os.WriteFile(at("/etc/machine-id"), []byte(strings.ReplaceAll(string(id), "-", "")), 0o444); err != nil {
			return err
		}
	}
	// The guest's resolver and hosts are not in its image.
	for _, path := range []string{"/etc/resolv.conf", "/etc/hosts"} {
		if text, err := os.ReadFile(path); err == nil {
			if err := os.WriteFile(at(path), text, 0o644); err != nil {
				return err
			}
		}
	}
	type step struct{ source, target string }
	steps := []step{{"sys", "/sys"}}
	for i, dir := range append([]string{"/tmp", "/var/tmp"}, spec.Disks...) {
		steps = append(steps, step{"store/disk" + strconv.Itoa(i), dir})
	}
	for i, bind := range spec.Binds {
		steps = append(steps, step{"binds/" + strconv.Itoa(i), bind.Target})
	}
	for _, s := range steps {
		// Read-only sources stay read-only: this namespace cannot lift what the guest's root set.
		if err := bindJobPath(filepath.Join(spec.Dir, s.source), at(s.target), false); err != nil {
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

// bindJobPath shows source, with everything mounted below it, at target, which it creates.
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
		// A read-only remount would leave the mounts below it writable.
		if err := setMountAttributes(atCwd, target, atRecursive, mountAttributes{set: mountReadOnly}); err != nil {
			return fmt.Errorf("make %s read-only: %w", target, err)
		}
	}
	return nil
}

// Newer mount calls the syscall package does not have. Their numbers are the same on every architecture.
const (
	sysOpenTree, sysMoveMount, sysMountSetattr = 428, 429, 442
	atCwd, atRecursive, atEmptyPath            = -100, 0x8000, 0x1000
	openTreeClone, moveMountFromEmptyPath      = 1, 4
	mountReadOnly, mountIDMap                  = 1, 0x100000
)

type mountAttributes struct{ set, clear, propagation, userNamespace uint64 }

func setMountAttributes(dir int, path string, flags uintptr, attributes mountAttributes) error {
	name, err := syscall.BytePtrFromString(path)
	if err != nil {
		return err
	}
	if _, _, errno := syscall.Syscall6(sysMountSetattr, uintptr(dir), uintptr(unsafe.Pointer(name)), flags,
		uintptr(unsafe.Pointer(&attributes)), unsafe.Sizeof(attributes), 0); errno != 0 {
		return errno
	}
	return nil
}

// mountWithIDs mounts source at target with its owners shifted into the user namespace.
func mountWithIDs(source, target string, namespace *os.File) error {
	from, err := syscall.BytePtrFromString(source)
	if err != nil {
		return err
	}
	to, err := syscall.BytePtrFromString(target)
	if err != nil {
		return err
	}
	cwd := atCwd
	tree, _, errno := syscall.Syscall(sysOpenTree, uintptr(cwd), uintptr(unsafe.Pointer(from)), openTreeClone|syscall.O_CLOEXEC)
	if errno != 0 {
		return errno
	}
	defer syscall.Close(int(tree))
	if err := setMountAttributes(int(tree), "", atEmptyPath, mountAttributes{set: mountIDMap, userNamespace: uint64(namespace.Fd())}); err != nil {
		return err
	}
	var empty byte
	if _, _, errno := syscall.Syscall6(sysMoveMount, tree, uintptr(unsafe.Pointer(&empty)), uintptr(cwd), uintptr(unsafe.Pointer(to)), moveMountFromEmptyPath, 0); errno != 0 {
		return errno
	}
	return nil
}

// runJobCommand runs the launcher or the stage of it that os.Args names.
func runJobCommand(args []string) int {
	if len(args) == 1 && args[0] == "__hold" {
		io.Copy(io.Discard, os.Stdin)
		return 0
	}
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
