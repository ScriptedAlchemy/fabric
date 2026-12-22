package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
)

// route receives the frames the hub sends for one process id.
type route interface{ deliver(Frame) }

// member serves the wire protocol on stdin and stdout.
type member struct {
	name        string
	cpus        int
	user        account // the root command's user
	toHub       *outbox[Frame]
	diskScratch bool

	mu       sync.Mutex
	routes   map[string]route
	procs    map[*proc]struct{}
	capacity int      // vCPUs of the other members, from the last capacity frame
	peers    []string // the names the other members advertised, from the last capacity frame
	// remoteRunning is the processes on the other members that the frame counted, by their readings and by what the hub
	// had sent them since.
	remoteRunning int
	// Load reports from a member that is not the origin. reporting is true while the reporter runs. spawns counts the
	// spawn frames received, in order, and unstarted holds the numbers of those whose process has not started yet.
	reporting       bool
	reported        int
	reportedStarted int
	spawns          int
	unstarted       map[int]struct{}
	sup             *supervisor
	cg              *cgroups // nil without cgroup v2 or the right to make a cgroup
	tally           tally
	running         sync.WaitGroup

	// Processes wait in startQueue for one of at most maxStarting starters, so a slow start never holds the frame
	// reader. startHook is for tests: it runs at each startStage of a start.
	startQueue   []*starting
	starters     int
	startersDone sync.WaitGroup
	startHook    func(*starting, startStage)
}

func runMember(args []string) int {
	flags := flag.NewFlagSet("member", flag.ExitOnError)
	name := flags.String("name", "", "member name")
	cpus := flags.Int("cpus", runtime.NumCPU(), "vCPUs this member offers")
	shared := flags.String("shared", "", "the span's shared directory: bind its tmp, var-tmp and home over /tmp, /var/tmp and the home directory, then seal the root")
	workDisk := flags.Bool("work-disk", false, "bind private IPC storage on the native work disk")
	userSpec := flags.String("user", "", "run the root command as NAME, UID, NAME:GID or UID:GID from the root's /etc/passwd")
	flags.Parse(args)
	if *name == "" || *cpus < 1 {
		fmt.Fprintln(os.Stderr, usage)
		return 2
	}
	user, err := lookupUser(*userSpec)
	if err != nil {
		fmt.Fprintf(os.Stderr, "fabric-span: member %s: %v\n", *name, err)
		return 2
	}
	if *shared != "" || *workDisk {
		ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGQUIT, syscall.SIGHUP, syscall.SIGTERM)
		err := sealRoot(ctx, *shared, user.home, *workDisk)
		cancel()
		if err != nil {
			fmt.Fprintf(os.Stderr, "fabric-span: member %s: %v\n", *name, err)
			return 2
		}
	}
	for _, fd := range []int{0, 1} {
		if isTerminal(fd) {
			makeRaw(fd)
		}
	}
	// A member may itself start with these ignored, as a shell's background job does. Handling them here
	// gives every process it starts the default action, as a new job has.
	signal.Notify(make(chan os.Signal, 1), syscall.SIGINT, syscall.SIGQUIT, syscall.SIGHUP, syscall.SIGTERM)
	m := &member{name: *name, cpus: *cpus, user: user, toHub: newOutbox[Frame](), diskScratch: *workDisk, routes: map[string]route{},
		procs: map[*proc]struct{}{}, cg: newCgroups(), tally: tally{decisions: map[Reason]int{}}}
	written := make(chan error, 1)
	go func() { written <- frameWriter(m.toHub, os.Stdout) }()
	kernel, arch := uname()
	if id, err := os.ReadFile("/proc/sys/kernel/random/boot_id"); err == nil {
		fmt.Fprintf(os.Stderr, "fabric-span: boot-id=%s\n", strings.TrimSpace(string(id)))
	}
	m.toHub.push(Hello{Member: m.name, CPUs: m.cpus, Kernel: kernel, Arch: arch})
	err = frameReader(os.Stdin, m.handle)
	m.stop()
	m.toHub.close()
	<-written
	fmt.Fprintf(os.Stderr, "fabric-span: member=%s %s\n", m.name, m.tallyString())
	if err != nil {
		fmt.Fprintln(os.Stderr, "fabric-span:", err)
		return 2
	}
	return 0
}

func (m *member) tallyString() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	outstanding := 0
	if m.sup != nil {
		outstanding = m.sup.pending
	}
	return fmt.Sprintf("%s outstanding=%d", m.tally.String(), outstanding)
}

func (m *member) handle(f Frame) {
	switch v := f.(type) {
	case Capacity:
		m.mu.Lock()
		m.capacity, m.remoteRunning, m.peers = v.Remote, v.Running, v.Members
		// The frame counts the first v.Routed spawns this member sent. The rest are in no frame yet.
		if m.sup != nil {
			m.sup.acknowledge(v.Routed)
		}
		m.mu.Unlock()
	case Spawn:
		if v.Target != "" && v.Target != m.name {
			// The hub pins a process by the name its origin gave. Under any other name it must not run here.
			m.mu.Lock()
			m.spawns++
			m.tally.spawned++
			m.startReports()
			m.mu.Unlock()
			exit := exitError(v.ID, fmt.Errorf("member %s was sent a process pinned to %s", m.name, v.Target))
			exit.NeverStarted = true
			m.toHub.push(exit)
			return
		}
		m.mu.Lock()
		m.enqueue(v)
		if !v.Supervise {
			m.startReports()
		}
		m.mu.Unlock()
	case Skip:
		m.mu.Lock()
		m.spawns++
		m.tally.spawned++
		m.startReports()
		m.mu.Unlock()
		sig := int(syscall.SIGKILL)
		m.toHub.push(Exit{ID: v.ID, Signal: &sig})
	case In, InEnd, Signal, Out, OutEnd, Exit, Stats, Credit, Closed:
		m.mu.Lock()
		r := m.routes[frameID(f)]
		m.mu.Unlock()
		if s, ok := f.(Signal); ok && r == nil && s.Signal == int(syscall.SIGKILL) {
			// A root that has exited here, or whose processes this member runs, may have left processes behind, and
			// may have processes still starting here.
			m.killStarts(s.ID)
			if m.cg != nil {
				m.cg.end(s.ID)
			}
		}
		if r != nil {
			r.deliver(f)
		}
	default:
		fmt.Fprintf(os.Stderr, "fabric-span: member %s ignores a %s frame from the hub\n", m.name, f.kind())
	}
}

// rootSpawn resolves the root command's environment and directory: its env entries are overrides applied in order
// over the agent's own environment, and an empty cwd is the agent's own working directory.
// ownEnv is the environment the root command's overrides apply over: the member's own, with HOME the root
// command user's.
func (m *member) ownEnv() []string {
	env := slices.DeleteFunc(os.Environ(), func(e string) bool { return strings.HasPrefix(e, "HOME=") })
	if m.user.cred != nil {
		return append(env, "HOME="+m.user.home)
	}
	if home, ok := os.LookupEnv("HOME"); ok {
		return append(env, "HOME="+home)
	}
	return env
}

func rootSpawn(s Spawn, own []string) Spawn {
	env := append([]string(nil), own...)
	for _, entry := range s.Env {
		key, _, _ := strings.Cut(entry, "=")
		env = slices.DeleteFunc(env, func(e string) bool { k, _, _ := strings.Cut(e, "="); return k == key })
		env = append(env, entry)
	}
	s.Env = env
	if s.Cwd == "" {
		s.Cwd, _ = os.Getwd()
	}
	return s
}

func frameID(f Frame) string {
	switch v := f.(type) {
	case Spawn:
		return v.ID
	case In:
		return v.ID
	case InEnd:
		return v.ID
	case Out:
		return v.ID
	case OutEnd:
		return v.ID
	case Signal:
		return v.ID
	case Exit:
		return v.ID
	case Stats:
		return v.ID
	case Credit:
		return v.ID
	case Closed:
		return v.ID
	}
	return ""
}

// stop ends every process this member runs and waits for them, so no supervised exec is left without a listener.
// The frame reader has returned, so no start is queued after this.
func (m *member) stop() {
	// A start in progress is killed, and the starters report each queued start as killed without starting it.
	m.killStarts("")
	m.startersDone.Wait()
	m.mu.Lock()
	if m.cg != nil {
		killCgroup(m.cg.base)
	}
	for p := range m.procs {
		syscall.Kill(-p.pid, syscall.SIGKILL)
		// No receiver will read more. A descendant in another process group may still hold the pipes open, so
		// this member closes its own ends rather than wait for end of file.
		for fd := 1; fd <= 2; fd++ {
			p.out[fd].close()
			p.outputs[fd].Close()
		}
	}
	m.mu.Unlock()
	m.running.Wait()
	if m.sup != nil {
		m.sup.close()
	}
	if m.cg != nil {
		// Nothing of a command outlives its member, a descendant that left its session included.
		m.cg.close()
	}
}

// cgroupFor makes the cgroup a process starts in: its root's own for a root command, a new one inside its root's for
// a process placed here. It returns the cgroup and a descriptor to start the process in it, or "" and -1.
func (m *member) cgroupFor(s Spawn) (string, int) {
	if m.cg == nil {
		return "", -1
	}
	return m.cg.pin(s)
}

// discardCgroup removes the cgroup of a process that did not start.
func (m *member) discardCgroup(s Spawn, dir string) {
	if dir == "" {
		return
	}
	m.cg.exited(rootOf(s), dir)
}

// rootOf is the id of the root command a spawn belongs to.
func rootOf(s Spawn) string {
	if s.Supervise {
		return s.ID
	}
	return s.Root
}

// procAttr starts a process in a process group of its own, in the cgroup behind cgroupFD when there is one.
func (m *member) procAttr(cgroupFD int, cred *syscall.Credential) *syscall.SysProcAttr {
	return &syscall.SysProcAttr{Setpgid: true, Credential: cred, UseCgroupFD: cgroupFD >= 0, CgroupFD: cgroupFD}
}

// proc is a process this member runs: the root command, or one placed here by another member.
type proc struct {
	m       *member
	id      string
	root    string // the root command this process belongs to
	cgroup  string // the cgroup it runs in, or "" without one
	pid     int
	stdin   *outbox[[]byte] // holds at most the credit this member granted for fd 0
	out     [3]*allowance   // what this member may still send of fds 1 and 2
	outputs [3]*os.File     // this member's ends of the process's fds 1 and 2
}

func (p *proc) deliver(f Frame) {
	switch v := f.(type) {
	case In:
		if p.stdin != nil {
			p.stdin.push(v.Data)
		}
	case InEnd:
		if p.stdin != nil {
			p.stdin.close()
		}
	case Signal:
		// SIGKILL ends the process with everything it started, as ending its command does.
		if v.Signal == int(syscall.SIGKILL) && p.cgroup != "" && killCgroup(p.cgroup) == nil {
			return
		}
		syscall.Kill(-p.pid, syscall.Signal(v.Signal))
	case Credit:
		if v.FD != 0 {
			p.out[v.FD].grant(v.Bytes)
		}
	case Closed:
		// The process's next write to this descriptor fails with EPIPE, as on a pipe whose reader closed.
		p.out[v.FD].close()
		p.outputs[v.FD].Close()
	}
}

type pipes struct{ child, parent [3]*os.File }

func newPipes(stdin StdinMode, sockets int) (*pipes, error) {
	p := &pipes{}
	for i := range 3 {
		if sockets&(1<<i) != 0 {
			pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
			if err != nil {
				p.closeAll()
				return nil, err
			}
			if i == 0 {
				// The relay carries stdin toward the child only. A write back fails with EPIPE, so its bytes are not lost.
				err = syscall.Shutdown(pair[0], syscall.SHUT_RD)
			}
			if err == nil {
				err = syscall.SetNonblock(pair[0], true)
			}
			if err != nil {
				syscall.Close(pair[0])
				syscall.Close(pair[1])
				p.closeAll()
				return nil, err
			}
			p.parent[i] = os.NewFile(uintptr(pair[0]), "span-stream")
			p.child[i] = os.NewFile(uintptr(pair[1]), "stdio")
			continue
		}
		if i == 0 && stdin == StdinNull {
			var err error
			p.child[0], err = os.Open(os.DevNull)
			if err != nil {
				return nil, err
			}
			continue
		}
		r, w, err := os.Pipe()
		if err != nil {
			p.closeAll()
			return nil, err
		}
		if i == 0 {
			p.child[i] = r
			if stdin == StdinEOF {
				w.Close()
			} else {
				p.parent[i] = w
			}
		} else {
			p.child[i], p.parent[i] = w, r
		}
	}
	return p, nil
}

func (p *pipes) closeAll() {
	for _, f := range append(p.child[:], p.parent[:]...) {
		if f != nil {
			f.Close()
		}
	}
}

func exitError(id string, err error) Exit {
	msg := err.Error()
	return Exit{ID: id, Error: &msg}
}

func spawnExecutable(s Spawn) (string, error) {
	if strings.Contains(s.Path, "/") {
		return s.Path, nil
	}
	path := ""
	for _, entry := range s.Env {
		if value, found := strings.CutPrefix(entry, "PATH="); found {
			path = value
			break
		}
	}
	result := syscall.ENOENT
	for _, dir := range strings.Split(path, ":") {
		if !filepath.IsAbs(dir) {
			dir = filepath.Join(s.Cwd, dir)
		}
		file := filepath.Join(dir, s.Path)
		info, err := os.Stat(file)
		if err != nil {
			if os.IsPermission(err) {
				result = syscall.EACCES
			}
			continue
		}
		if info.Mode().IsRegular() && syscall.Access(file, 1) == nil {
			return file, nil
		}
		result = syscall.EACCES
	}
	return "", result
}

func (m *member) startPlain(st *starting) {
	s := st.spawn
	m.mu.Lock()
	m.tally.spawned++
	m.mu.Unlock()
	if st.isKilled() {
		m.startFailed(st, nil)
		return
	}
	// Only the root command's path is searched on PATH. A redirected exec's path is the caller's, which the kernel
	// resolves against the cwd, and an interpreter gets it unchanged as the script's name.
	file := s.Path
	if s.Supervise {
		var err error
		if file, err = spawnExecutable(s); err != nil {
			m.startFailed(st, &os.PathError{Op: "exec", Path: s.Path, Err: err})
			return
		}
	}
	fds, err := newPipes(s.Stdin, s.Sockets)
	if err != nil {
		m.startFailed(st, err)
		return
	}
	cgroup, cgroupFD := m.cgroupFor(s)
	if !st.pinned(cgroup) {
		if cgroupFD >= 0 {
			syscall.Close(cgroupFD)
		}
		m.discardCgroup(s, cgroup)
		fds.closeAll()
		m.startFailed(st, nil)
		return
	}
	var process *os.Process
	if s.hasCredentials() {
		process, err = startAs(file, s, fds.child[:], m.procAttr(cgroupFD, nil), st.forked)
	} else {
		var cred *syscall.Credential
		if s.Supervise {
			cred = m.user.cred
		}
		process, err = os.StartProcess(file, s.Argv, &os.ProcAttr{Dir: s.Cwd, Env: s.Env, Files: fds.child[:], Sys: m.procAttr(cgroupFD, cred)})
	}
	if cgroupFD >= 0 {
		syscall.Close(cgroupFD)
	}
	if err != nil {
		m.discardCgroup(s, cgroup)
		fds.closeAll()
		m.startFailed(st, err)
		return
	}
	m.run(st, process, fds, cgroup)
}

// run streams a started process's descriptors and reports its exit once both outputs reach end of file.
// The process's route stays its start, which hands it the frames held so far.
func (m *member) run(st *starting, process *os.Process, fds *pipes, cgroup string) {
	started := time.Now()
	for _, f := range fds.child {
		f.Close()
	}
	m.hook(st, startForked)
	s := st.spawn
	id := s.ID
	p := &proc{m: m, id: id, root: rootOf(s), cgroup: cgroup, pid: process.Pid, out: [3]*allowance{nil, newAllowance(), newAllowance()},
		outputs: [3]*os.File{nil, fds.parent[1], fds.parent[2]}}
	socketInput := s.Sockets&1 != 0
	var inputDone chan struct{}
	if fds.parent[0] != nil {
		p.stdin = newOutbox[[]byte]()
		inputDone = make(chan struct{})
		go func() {
			defer close(inputDone)
			m.writeInput(p, fds.parent[0], socketInput)
		}()
	}
	m.mu.Lock()
	m.procs[p] = struct{}{}
	delete(m.unstarted, st.n)
	m.mu.Unlock()
	m.running.Add(1)
	st.handOver(p)
	var outputs sync.WaitGroup
	for fd := 1; fd <= 2; fd++ {
		outputs.Add(1)
		go func() {
			defer outputs.Done()
			pump(fds.parent[fd], p.out[fd], func(b []byte) { m.toHub.push(Out{ID: id, FD: fd, Data: b}) })
			if s.Sockets&(1<<fd) != 0 {
				m.toHub.push(OutEnd{ID: id, FD: fd})
			}
		}()
	}
	go func() {
		defer m.running.Done()
		state, err := process.Wait()
		elapsed := time.Since(started)
		outputs.Wait()
		if p.stdin != nil {
			p.stdin.close()
			if socketInput {
				fds.parent[0].Close()
				<-inputDone
			}
		}
		m.mu.Lock()
		delete(m.routes, id)
		delete(m.procs, p)
		m.mu.Unlock()
		if p.cgroup != "" {
			m.cg.exited(p.root, p.cgroup)
		}
		if err != nil {
			m.toHub.push(exitError(id, err))
			return
		}
		if usage, ok := state.SysUsage().(*syscall.Rusage); ok {
			ms := func(t syscall.Timeval) float64 { return float64(t.Sec)*1000 + float64(t.Usec)/1000 }
			m.toHub.push(Stats{ID: id, UserMs: ms(usage.Utime), SystemMs: ms(usage.Stime),
				ElapsedMs: float64(elapsed) / float64(time.Millisecond), MaxRssKiB: float64(usage.Maxrss)})
		}
		m.toHub.push(exitFrame(id, state.Sys().(syscall.WaitStatus)))
	}()
}

func (m *member) writeInput(p *proc, stdin *os.File, placed bool) {
	defer stdin.Close()
	if placed {
		defer p.stdin.close()
		m.toHub.push(Credit{ID: p.id, FD: 0, Bytes: initialCredit})
	}
	failed := false
	p.stdin.drain(func(batch [][]byte) error {
		for _, b := range batch {
			if !failed {
				_, err := stdin.Write(b)
				failed = err != nil
				if failed && placed {
					m.toHub.push(InEnd{ID: p.id})
					return err
				}
			}
			// Bytes a process that closed its stdin will never read are dropped, and granted again all the same.
			if len(b) > 0 {
				m.toHub.push(Credit{ID: p.id, FD: 0, Bytes: int64(len(b))})
			}
		}
		return nil
	})
}

func exitFrame(id string, ws syscall.WaitStatus) Exit {
	if ws.Signaled() {
		sig := int(ws.Signal())
		return Exit{ID: id, Signal: &sig}
	}
	status := ws.ExitStatus()
	return Exit{ID: id, Status: &status}
}

// pump reads r until end of file and hands each chunk to emit. It reads only what allow lets it send, so a writer
// whose receiver is slow blocks as it would on a full pipe.
func pump(r io.ReadCloser, allow *allowance, emit func([]byte)) {
	defer r.Close()
	for {
		n := allow.wait(32 << 10)
		if n == 0 {
			return
		}
		buf := make([]byte, n)
		n, err := r.Read(buf)
		if n > 0 {
			allow.spend(n)
			emit(buf[:n])
		}
		if err != nil {
			return
		}
	}
}
