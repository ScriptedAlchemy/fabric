package main

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"hash/maphash"
	"net"
	"os"
	"path"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
	"unsafe"
)

// stubSocket is where a stub asks the supervisor what it stands in for.
const stubSocket = "@fabric-span.stub"

const maxExecInspections = 4

// phase is where a redirected exec stands.
type phase int

const (
	// The stub path is in the caller's memory and the exec has been continued.
	phaseRewritten phase = iota
	// The exec opened the stub file and the original bytes are back. The stub has not checked in.
	phaseStarted
)

// redirect is one exec the supervisor sent to the stub. It is keyed on a pidfd taken when the exec notified: the
// thread's own while the stub path is in its memory, then its process's until the stub checks in. The caller's memory
// is written only while that thread is alive and blocked in the exec, so no write reaches memory another task reuses.
type redirect struct {
	phase     phase
	tid, tgid int
	pidfd     int
	watch     int32 // the exit watch on pidfd
	mem       taskMemory
	addr      uint64
	saved     []byte
	spawn     Spawn // the original exec; the id is assigned when the stub checks in
	family    uint64
	began     time.Time
	probe     bool
}

// supervisor places the execs of supervised processes. One per member; one listener per supervised process.
type supervisor struct {
	m            *member
	stub         *stubFile
	stubID       [2]uint64 // device and inode of the stub file, as a caller must see it
	sock         net.Listener
	inspections  chan struct{} // bounds work across all listeners on this member
	stopSampling chan struct{}
	familySeed   maphash.Seed

	// Guarded by m.mu.
	launchers map[int]bool                   // tgids whose next exec is the root command's own
	stubs     map[int]bool                   // tgids of stubs that have checked in; their exec is local
	rewritten map[int]*redirect              // by the exec's tid
	started   map[int]*redirect              // by tgid, which the stub's pid becomes
	pending   int                            // redirected processes that have not exited
	rootStdio map[string]map[string]struct{} // pipe identities by root command
	local     map[int]*localExec             // processes kept here by load, by tgid
	waiting   int                            // tracked local processes recently observed waiting
	costs     placementCosts
	watches   map[int32]exitWatch
	nextWatch int32
	exits     int // epoll instance that reports when a watched task exits; open for the member's life
}

// exitWatch runs gone, with m.mu held, once the task behind pidfd exits. It closes pidfd when it owns it.
type exitWatch struct {
	pidfd int
	owned bool
	gone  func()
}

func newSupervisor(m *member) (*supervisor, error) {
	s := &supervisor{m: m, launchers: map[int]bool{}, stubs: map[int]bool{},
		rewritten: map[int]*redirect{}, started: map[int]*redirect{}, rootStdio: map[string]map[string]struct{}{},
		local: map[int]*localExec{}, watches: map[int32]exitWatch{}, inspections: make(chan struct{}, maxExecInspections),
		stopSampling: make(chan struct{}), familySeed: maphash.MakeSeed()}
	// The socket comes first: when another supervisor in this network namespace holds it, /.s is that one's
	// and must stay mounted.
	sock, err := net.Listen("unix", stubSocket)
	if err != nil {
		return nil, err
	}
	s.sock = sock
	exits, err := syscall.EpollCreate1(syscall.EPOLL_CLOEXEC)
	if err != nil {
		sock.Close()
		return nil, err
	}
	s.exits = exits
	stub, err := mountStubFile(s.opened)
	if err != nil {
		sock.Close()
		syscall.Close(exits)
		return nil, err
	}
	s.stub = stub
	var st syscall.Stat_t
	if err := syscall.Stat(stubPath, &st); err != nil {
		stub.unmount()
		sock.Close()
		syscall.Close(exits)
		return nil, err
	}
	s.stubID = [2]uint64{st.Dev, st.Ino}
	go s.acceptStubs()
	go s.reapExits()
	go s.sampleLoad()
	return s, nil
}

func (s *supervisor) close() {
	close(s.stopSampling)
	s.sock.Close()
	s.stub.unmount()
	s.m.mu.Lock()
	for tgid := range s.local {
		s.untrack(tgid)
	}
	s.rootStdio = map[string]map[string]struct{}{}
	s.m.mu.Unlock()
}

// retainRootStdio records one pipe or socket identity inherited by a root command. The map is keyed by root because a
// detached descendant may keep using the identity after the root process exits.
func (s *supervisor) retainRootStdio(root, target string) {
	identities := s.rootStdio[root]
	if identities == nil {
		identities = map[string]struct{}{}
		s.rootStdio[root] = identities
	}
	identities[target] = struct{}{}
}

// releaseRootStdio drops one root's identities when its seccomp filter has no remaining user. The listener HUP is
// later than the root's own exit and follows descendants that inherited the filter.
func (s *supervisor) releaseRootStdio(root string) {
	delete(s.rootStdio, root)
}

// onExit runs gone with m.mu held when the task behind pidfd exits, and returns 0 when it cannot watch it. With owned
// the watch closes pidfd when it ends, or at once when it cannot start. The caller holds m.mu.
func (s *supervisor) onExit(pidfd int, owned bool, gone func()) int32 {
	s.nextWatch++
	token := s.nextWatch
	event := syscall.EpollEvent{Events: syscall.EPOLLIN, Fd: token}
	if syscall.EpollCtl(s.exits, syscall.EPOLL_CTL_ADD, pidfd, &event) != nil {
		if owned {
			syscall.Close(pidfd)
		}
		return 0
	}
	s.watches[token] = exitWatch{pidfd, owned, gone}
	return token
}

// forget ends a watch without running it. The caller holds m.mu.
func (s *supervisor) forget(token int32) {
	w, ok := s.watches[token]
	if !ok {
		return
	}
	delete(s.watches, token)
	if w.owned {
		syscall.Close(w.pidfd)
	} else {
		syscall.EpollCtl(s.exits, syscall.EPOLL_CTL_DEL, w.pidfd, nil)
	}
}

// reapExits runs each watch whose task has exited.
func (s *supervisor) reapExits() {
	events := make([]syscall.EpollEvent, 64)
	for {
		n, err := syscall.EpollWait(s.exits, events, -1)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			return
		}
		s.m.mu.Lock()
		for _, e := range events[:n] {
			if w, ok := s.watches[e.Fd]; ok {
				s.forget(e.Fd)
				w.gone()
			}
		}
		s.m.mu.Unlock()
	}
}

// track counts a process kept here by load until it exits. The caller holds m.mu.
func (s *supervisor) track(tgid int, family uint64) {
	exec := &localExec{family: family, started: time.Now()}
	if old := s.local[tgid]; old != nil {
		if w, ok := s.watches[old.watch]; ok && !exited(w.pidfd) {
			exec.watch = old.watch
			if old.waiting {
				s.waiting--
			}
			s.local[tgid] = exec
			return
		}
		// The counted process exited and its pid now names another.
		s.untrack(tgid)
	}
	fd, err := pidfdOpen(tgid, 0)
	if err != nil {
		return
	}
	exec.watch = s.onExit(fd, true, func() {
		if ended := s.local[tgid]; ended != nil {
			s.costs.observeLocal(ended.family, time.Since(ended.started))
			s.untrack(tgid)
		}
	})
	if exec.watch != 0 {
		s.local[tgid] = exec
	}
}

// untrack stops counting a process. The caller holds m.mu.
func (s *supervisor) untrack(tgid int) {
	if exec := s.local[tgid]; exec != nil {
		delete(s.local, tgid)
		if exec.waiting {
			s.waiting--
		}
		s.forget(exec.watch)
	}
}

// drop forgets a redirect whose exec will not run the stub, without writing to its caller. The caller holds m.mu.
func (s *supervisor) drop(r *redirect) {
	switch {
	case r.phase == phaseRewritten && s.rewritten[r.tid] == r:
		delete(s.rewritten, r.tid)
		s.forget(r.watch)
		syscall.Close(r.pidfd)
		r.mem.Close()
	case r.phase == phaseStarted && s.started[r.tgid] == r:
		delete(s.started, r.tgid)
		s.forget(r.watch)
	default:
		return
	}
	s.pending--
	if r.probe {
		s.costs.probing = false
	}
}

// startSupervised runs a root command under the exec filter through the launcher role.
func (m *member) startSupervised(st *starting) {
	sp := st.spawn
	m.mu.Lock()
	m.tally.supervised++
	if m.sup == nil {
		sup, err := newSupervisor(m)
		if err != nil {
			fmt.Fprintf(os.Stderr, "fabric-span: member %s cannot redirect execs: %v\n", m.name, err)
		}
		m.sup = sup
	}
	sup := m.sup
	m.mu.Unlock()
	if sup == nil {
		m.startPlain(st)
		return
	}
	pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		m.startFailed(st, err)
		return
	}
	ours, theirs := os.NewFile(uintptr(pair[0]), "launch"), os.NewFile(uintptr(pair[1]), "launch")
	defer ours.Close()
	fds, err := newPipes(sp.Stdin)
	if err != nil {
		theirs.Close()
		m.startFailed(st, err)
		return
	}
	self, _ := os.Executable()
	cgroup, cgroupFD := m.cgroupFor(sp)
	if !st.pinned(cgroup) {
		theirs.Close()
		if cgroupFD >= 0 {
			syscall.Close(cgroupFD)
		}
		m.discardCgroup(sp, cgroup)
		fds.closeAll()
		m.startFailed(st, nil)
		return
	}
	m.mu.Lock()
	for _, f := range fds.child[1:] {
		if target, err := os.Readlink("/proc/self/fd/" + strconv.Itoa(int(f.Fd()))); err == nil {
			sup.retainRootStdio(sp.ID, target)
		}
	}
	process, err := os.StartProcess(self, []string{"fabric-span", "__launch"}, &os.ProcAttr{Dir: sp.Cwd,
		Files: append(fds.child[:], theirs), Sys: m.procAttr(cgroupFD, m.user.cred)})
	if err == nil {
		sup.launchers[process.Pid] = true
	}
	m.mu.Unlock()
	theirs.Close()
	if cgroupFD >= 0 {
		syscall.Close(cgroupFD)
	}
	if err != nil {
		m.discardCgroup(sp, cgroup)
		fds.closeAll()
		m.mu.Lock()
		sup.releaseRootStdio(sp.ID)
		m.mu.Unlock()
		m.startFailed(st, err)
		return
	}
	st.forked(process)
	ours.Write(append(Encode(sp), '\n'))
	listener, err := receiveFD(int(ours.Fd()))
	if err == nil {
		go sup.watch(listener, sp.ID)
	} else {
		m.mu.Lock()
		sup.releaseRootStdio(sp.ID)
		m.mu.Unlock()
		if !st.isKilled() {
			fmt.Fprintf(os.Stderr, "fabric-span: launcher for %s sent no listener: %v\n", sp.ID, err)
		}
	}
	m.run(st, process, fds, cgroup)
}

// runLauncher is the child that installs the filter, hands its listener to the member and execs the root command.
func runLauncher() int {
	// The filter and the no-new-privileges bit belong to the thread that sets them, and only that thread's exec keeps
	// them. Without the lock the goroutine can move to another thread at any blocking call before the exec.
	runtime.LockOSThread()
	thread := syscall.Gettid()
	sock := os.NewFile(3, "launch")
	line, err := bufio.NewReader(sock).ReadBytes('\n')
	if err != nil {
		fmt.Fprintln(os.Stderr, "fabric-span: launcher:", err)
		return 126
	}
	f, err := Decode(bytes.TrimSuffix(line, []byte("\n")))
	sp, ok := f.(Spawn)
	if err != nil || !ok {
		fmt.Fprintln(os.Stderr, "fabric-span: launcher got no spawn frame:", err)
		return 126
	}
	listener, err := installExecFilter()
	if err != nil {
		fmt.Fprintln(os.Stderr, "fabric-span: launcher:", err)
		return 126
	}
	if err := syscall.Sendmsg(3, []byte{0}, syscall.UnixRights(listener), nil, 0); err != nil {
		fmt.Fprintln(os.Stderr, "fabric-span: launcher:", err)
		return 126
	}
	syscall.Close(listener)
	sock.Close()
	file, err := spawnExecutable(sp)
	if err == nil && syscall.Gettid() != thread {
		err = errors.New("the launcher left the thread that holds its exec filter")
	}
	if err == nil {
		err = syscall.Exec(file, sp.Argv, sp.Env)
	}
	fmt.Fprintf(os.Stderr, "fabric-span: %s: %v\n", sp.Path, err)
	if err == syscall.ENOENT {
		return 127
	}
	return 126
}

func receiveFD(sock int) (int, error) {
	oob := make([]byte, syscall.CmsgSpace(4))
	_, oobn, _, _, err := syscall.Recvmsg(sock, make([]byte, 1), oob, 0)
	if err != nil {
		return -1, err
	}
	msgs, err := syscall.ParseSocketControlMessage(oob[:oobn])
	if err != nil || len(msgs) != 1 {
		return -1, fmt.Errorf("no descriptor in the message")
	}
	fds, err := syscall.ParseUnixRights(&msgs[0])
	if err != nil || len(fds) != 1 {
		return -1, fmt.Errorf("no descriptor in the message")
	}
	syscall.CloseOnExec(fds[0])
	return fds[0], nil
}

// watch answers the exec notifications of one root command's process tree until no task uses its filter.
func (s *supervisor) watch(listener int, root string) {
	defer syscall.Close(listener)
	defer func() {
		s.m.mu.Lock()
		s.releaseRootStdio(root)
		s.m.mu.Unlock()
	}()
	var active sync.WaitGroup
	defer active.Wait()
	for {
		if hup, err := pollIn(listener); err != nil || hup {
			return
		}
		s.inspections <- struct{}{}
		var n seccompNotif
		if e := ioctlPtr(listener, ioctlNotifRecv, unsafe.Pointer(&n)); e != 0 {
			<-s.inspections
			if e == syscall.EINTR || e == syscall.ENOENT {
				continue
			}
			return
		}
		active.Add(1)
		go func() {
			defer active.Done()
			defer func() { <-s.inspections }()
			s.answer(listener, &n, root)
		}()
	}
}

func (s *supervisor) answer(listener int, n *seccompNotif, root string) {
	tid := int(n.Pid)
	r, d, _ := s.decide(listener, n, tid, root)
	m := s.m
	m.mu.Lock()
	m.tally.decisions[d.Reason]++
	m.mu.Unlock()
	resp := seccompResp{ID: n.ID, Flags: notifFlagContinue}
	if e := ioctlPtr(listener, ioctlNotifSend, unsafe.Pointer(&resp)); e != 0 && r != nil {
		// A fatal signal ended the caller before the exec was continued. Its memory is no longer its own to write.
		m.mu.Lock()
		s.drop(r)
		m.mu.Unlock()
	}
}

// decide gathers the facts for one exec and, for a remote placement, writes the stub path into the caller.
// It returns as soon as a gathered fact keeps the exec local.
func (s *supervisor) decide(listener int, n *seccompNotif, tid int, root string) (*redirect, Decision, int) {
	began := time.Now()
	m := s.m
	facts := ExecFacts{StubPathLen: len(stubPath), CPUs: m.cpus}
	tgid, err := taskStatusField(tid, "Tgid")
	local := func(r Reason) (*redirect, Decision, int) { facts.Blocked = r; return nil, Place(facts), tgid }
	if err != nil {
		return local(ReasonUnreadable)
	}
	m.mu.Lock()
	// A redirect still waiting for this thread or process belongs to an exec that failed. Its bytes stay as they are:
	// the caller has run on since, so a write now would land in memory it may have reused.
	if s.rewritten[tid] != nil || s.started[tgid] != nil {
		if ioctlPtr(listener, ioctlNotifIDValid, unsafe.Pointer(&n.ID)) != 0 {
			m.mu.Unlock()
			return local(ReasonUnreadable)
		}
		if old := s.rewritten[tid]; old != nil {
			s.drop(old)
		}
		if old := s.started[tgid]; old != nil {
			s.drop(old)
		}
	}
	agent := s.launchers[tgid] || s.stubs[tgid]
	delete(s.launchers, tgid)
	if agent {
		m.mu.Unlock()
		return local(ReasonAgent)
	}
	// Without a peer, continue the original syscall without reading its arguments
	// or descriptors. The kernel still checks the exec, exactly as on the host.
	if m.capacity <= 0 {
		s.track(tgid, 0)
		m.mu.Unlock()
		return local(ReasonNoRemoteSlot)
	}
	m.mu.Unlock()
	pathArg, argvArg, envArg := n.Args[0], n.Args[1], n.Args[2]
	if n.Nr == nrExecveat {
		// Flags alone are enough to rule these out; no need to read the path.
		if n.Args[4] != 0 {
			return local(ReasonExecAt)
		}
		pathArg, argvArg, envArg = n.Args[1], n.Args[2], n.Args[3]
	}
	mem, err := openTaskMemory(tid)
	if err != nil {
		return local(ReasonUnreadable)
	}
	r := &redirect{tid: tid, tgid: tgid, mem: mem, addr: pathArg, began: began}
	keep := false
	defer func() {
		if !keep {
			mem.Close()
		}
	}()
	file, err := mem.cString(pathArg)
	if err != nil {
		return local(ReasonUnreadable)
	}
	// Every execveat flag fails the stub's exec, or answers for the stub file, before the kernel opens it: unknown flags
	// give EINVAL on 6.12, AT_EXECVE_CHECK returns after the open on 7.3, and AT_SYMLINK_NOFOLLOW judges the wrong file.
	if n.Nr == nrExecveat && int32(n.Args[0]) != atFdcwd && !path.IsAbs(file) {
		return local(ReasonExecAt)
	}
	// An exec after setuid past RLIMIT_NPROC fails with EAGAIN before the open.
	if flags, err := taskFlags(tid); err != nil || flags&pfNprocExceeded != 0 {
		return local(ReasonNproc)
	}
	facts.PathLen = len(file)
	env, err := mem.stringArray(envArg)
	if err != nil {
		return local(ReasonUnreadable)
	}
	facts.Preference = preferenceFromEnv(env)
	if facts.Preference == PreferLocal {
		return local(ReasonOptOut)
	}
	facts.StdinTTY = stdinIsTerminal(tid)
	facts.InheritsDescriptor = inheritsDescriptor(tid)
	facts.StdioPipe = s.stdioPipe(tid, root)
	if reason := facts.blocked(); reason != "" {
		return local(reason)
	}
	stdin := placedStdin(tid)
	if stdin == "" {
		return local(ReasonStdin)
	}
	argvMem := newExecMemory(mem.f, os.Getpagesize())
	r.family = execFamily(s.familySeed, file, argvMem, argvArg)
	hint := costHintFromEnv(env)
	m.mu.Lock()
	if facts.Preference == PreferAny {
		s.costs.attempt++
	}
	d, _ := s.place(facts, tgid, r.family, hint)
	m.mu.Unlock()
	if d.Where == Local {
		return nil, d, tgid
	}
	program, ok := s.program(tid, file)
	if !ok {
		return local(ReasonNotRunnable)
	}
	// The stub finds this supervisor through an abstract socket, which exists only in this network namespace.
	if !sameNamespace(tid, "net") {
		return local(ReasonNamespace)
	}
	argv, err := argvMem.stringArray(argvArg)
	if err != nil {
		return local(ReasonUnreadable)
	}
	if len(argv) == 0 || argv[0] == "" {
		return local(ReasonNotRunnable)
	}
	cwd, err := os.Readlink("/proc/" + strconv.Itoa(tid) + "/cwd")
	if err != nil {
		return local(ReasonUnreadable)
	}
	if !allText(program, cwd) || !allText(argv...) || !allText(env...) {
		return local(ReasonNotText)
	}
	// /dev/shm is private to each member, so a process told to use something there must run where it was made.
	if mentionsDevShm(cwd, file, argv, env) {
		return local(ReasonDevShm)
	}
	creds, err := callerCredentials(tid)
	if err != nil {
		if errors.Is(err, errCredentialWireLimit) {
			return local(ReasonCredentials)
		}
		return local(ReasonUnreadable)
	}
	r.spawn = creds
	r.spawn.Path, r.spawn.Argv, r.spawn.Env, r.spawn.Cwd = program, argv, env, cwd
	r.spawn.Stdin = stdin
	r.spawn.Root = root
	// A stub gets its process ID when it connects. Reserve the same number of bytes before rewriting the exec.
	wire := r.spawn
	wire.ID = zeroProcessID
	if !spawnFitsWire(wire, maxLine, maxFrameNodes) {
		return local(ReasonWireLimit)
	}
	if r.pidfd, err = pidfdOpen(tid, pidfdThread); err != nil {
		return local(ReasonUnreadable)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	// The task may have died and its pid been reused since the notification; the memory and pidfd must be its own.
	if ioctlPtr(listener, ioctlNotifIDValid, unsafe.Pointer(&n.ID)) != 0 {
		syscall.Close(r.pidfd)
		return local(ReasonUnreadable)
	}
	// Another inspection may have taken the available capacity. Commit the final load
	// decision and its reservation under one lock, before continuing the syscall.
	d, r.probe = s.place(facts, tgid, r.family, hint)
	if d.Where == Local {
		syscall.Close(r.pidfd)
		return nil, d, tgid
	}
	r.saved = make([]byte, len(stubPath)+1)
	if _, err := mem.f.ReadAt(r.saved, int64(pathArg)); err != nil {
		syscall.Close(r.pidfd)
		return local(ReasonUnreadable)
	}
	if string(r.saved) != (file + "\x00")[:len(r.saved)] {
		syscall.Close(r.pidfd)
		return local(ReasonUnreadable)
	}
	if _, err := mem.f.WriteAt(append([]byte(stubPath), 0), int64(pathArg)); err != nil {
		syscall.Close(r.pidfd)
		return local(ReasonUnreadable)
	}
	keep = true
	s.rewritten[tid] = r
	s.pending++
	s.untrack(tgid)
	if r.probe {
		s.costs.startProbe()
	} else if facts.Preference == PreferAny {
		s.costs.update(r.family, func(c *familyCost) { c.warm = true })
	}
	r.watch = s.onExit(r.pidfd, false, func() { s.drop(r) })
	return r, d, tgid
}

// place checks current capacity and counts a local decision while the member lock is held.
func (s *supervisor) place(facts ExecFacts, tgid int, family uint64, hint costHint) (Decision, bool) {
	facts.Local, facts.Outstanding, facts.RemoteCapacity = len(s.local), s.pending, s.m.capacity
	facts.Waiting = s.waiting
	if exec := s.local[tgid]; exec != nil {
		facts.Local--
		if exec.waiting {
			facts.Waiting--
		}
	}
	facts.Cost = s.costs.facts(family, hint, facts.Local-facts.Waiting, facts.CPUs, facts.Outstanding, facts.RemoteCapacity)
	d := Place(facts)
	if countsAsLoad(d.Reason) {
		s.track(tgid, family)
	}
	if d.Reason == ReasonBreakEven && facts.Cost.warm {
		s.costs.update(family, func(c *familyCost) { c.warm = false })
	}
	return d, d.Reason == ReasonBusy && s.costs.mayProbe(facts.Cost)
}

func execFamily(seed maphash.Seed, file string, mem *execMemory, argvAddr uint64) uint64 {
	var key maphash.Hash
	key.SetSeed(seed)
	base := path.Base(file)
	switch base {
	case "sh", "ash", "dash", "bash", "zsh", "exe", "busybox":
		// Shell scripts and inline programs have different costs. BusyBox can
		// invoke an applet through the same binary with a different argv[0].
		argv, err := mem.stringArrayPrefix(argvAddr, 3)
		if err != nil {
			return 0
		}
		key.WriteString(file)
		if len(argv) != 0 && (file == "/proc/self/exe" || base == "busybox") {
			key.WriteByte(0)
			key.WriteString(argv[0])
		}
		if len(argv) >= 2 {
			key.WriteByte(0)
			key.WriteString(argv[1])
			if len(argv) >= 3 && strings.HasPrefix(argv[1], "-") && strings.Contains(argv[1], "c") {
				key.WriteByte(0)
				key.WriteString(argv[2])
			}
		}
	default:
		key.WriteString(file)
	}
	return key.Sum64()
}

// stdioPipe reports whether fd 1 or 2 of a task is a pipe or socket the root command was not started with.
func (s *supervisor) stdioPipe(tid int, root string) bool {
	dir := "/proc/" + strconv.Itoa(tid) + "/fd/"
	for fd := 1; fd <= 2; fd++ {
		target, err := os.Readlink(dir + strconv.Itoa(fd))
		if err != nil || !(strings.HasPrefix(target, "pipe:") || strings.HasPrefix(target, "socket:")) {
			continue
		}
		s.m.mu.Lock()
		_, rootOwned := s.rootStdio[root][target]
		s.m.mu.Unlock()
		if !rootOwned {
			return true
		}
	}
	return false
}

func mentionsDevShm(cwd, file string, argv, env []string) bool {
	return slices.ContainsFunc(append(append([]string{cwd, file}, argv...), env...), func(v string) bool {
		return strings.Contains(v, "/dev/shm")
	})
}

func allText(values ...string) bool {
	for _, v := range values {
		if !utf8.ValidString(v) {
			return false
		}
	}
	return true
}

// program returns the path another member should exec for file, or false when the caller would not
// exec a program another member can start: a regular executable file that begins with an ELF header or #!,
// under a root where the stub path is the stub. BusyBox runs its applets through /proc/self/exe, which
// names the caller's own executable.
func (s *supervisor) program(tid int, file string) (string, bool) {
	task := "/proc/" + strconv.Itoa(tid)
	var st syscall.Stat_t
	if syscall.Stat(task+"/root"+stubPath, &st) != nil || st.Dev != s.stubID[0] || st.Ino != s.stubID[1] {
		return "", false
	}
	if file == "/proc/self/exe" {
		exe, err := os.Readlink(task + "/exe")
		if err != nil {
			return "", false
		}
		file = exe
	} else if strings.HasPrefix(path.Clean(file), "/proc/") {
		return "", false
	}
	full := task + "/root" + file
	if !path.IsAbs(file) {
		full = task + "/cwd/" + file
	}
	if syscall.Stat(full, &st) != nil || st.Mode&syscall.S_IFMT != syscall.S_IFREG || st.Mode&0o111 == 0 {
		return "", false
	}
	f, err := os.Open(full)
	if err != nil {
		return "", false
	}
	defer f.Close()
	head := make([]byte, 4)
	if n, _ := f.Read(head); n < 2 {
		return "", false
	}
	return file, bytes.Equal(head, []byte("\x7fELF")) || bytes.HasPrefix(head, []byte("#!"))
}

// opened runs when an exec opens the stub file, after the kernel has copied the path.
func (s *supervisor) opened(tid int) {
	s.m.mu.Lock()
	defer s.m.mu.Unlock()
	r := s.rewritten[tid]
	if r == nil {
		return
	}
	if exited(r.pidfd) {
		// The thread that wrote this tid is gone, and another task opens the stub.
		s.drop(r)
		return
	}
	// The thread is alive and blocked in this open, so its memory is the memory the exec read.
	r.mem.f.WriteAt(r.saved, int64(r.addr))
	r.mem.Close()
	delete(s.rewritten, tid)
	s.forget(r.watch)
	syscall.Close(r.pidfd)
	r.phase = phaseStarted
	s.started[r.tgid] = r
	// The stub path is gone from the caller. Until the stub checks in, the redirect lasts as long as its process.
	r.watch = 0
	if fd, err := pidfdOpen(r.tgid, 0); err == nil {
		r.watch = s.onExit(fd, true, func() { s.drop(r) })
	}
}

func (s *supervisor) acceptStubs() {
	for {
		conn, err := s.sock.Accept()
		if err != nil {
			return
		}
		go s.serveStub(conn.(*net.UnixConn))
	}
}

func peerPid(conn *net.UnixConn) int {
	raw, err := conn.SyscallConn()
	if err != nil {
		return 0
	}
	pid := 0
	raw.Control(func(fd uintptr) {
		if cred, err := syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED); err == nil {
			pid = int(cred.Pid)
		}
	})
	return pid
}

// stubLink relays the frames of one redirected process between its stub and the hub.
type stubLink struct {
	s       *supervisor
	id      string
	toStub  *outbox[Frame]
	exited  bool
	family  uint64
	began   time.Time
	probe   bool
	stats   Stats
	statsAt time.Time
}

func (l *stubLink) deliver(f Frame) {
	switch v := f.(type) {
	case Out:
		l.toStub.push(f)
	case Stats:
		l.s.m.mu.Lock()
		l.stats, l.statsAt = v, time.Now()
		l.s.m.mu.Unlock()
		l.toStub.push(f)
	case Exit:
		m := l.s.m
		m.mu.Lock()
		if !l.exited {
			l.exited = true
			l.s.pending--
			if l.probe {
				l.s.costs.probing = false
			}
			if v.Status != nil && *v.Status == 0 && !l.statsAt.IsZero() {
				millis := func(ms float64) time.Duration {
					return time.Duration(min(ms, float64(time.Hour/time.Millisecond)) * float64(time.Millisecond))
				}
				l.s.costs.observeRemote(l.family, l.statsAt.Sub(l.began),
					millis(l.stats.ElapsedMs), millis(l.stats.UserMs+l.stats.SystemMs))
			}
			delete(m.routes, l.id)
		}
		m.mu.Unlock()
		l.toStub.push(f)
		l.toStub.close()
	}
}

func (s *supervisor) serveStub(conn *net.UnixConn) {
	defer conn.Close()
	pid := peerPid(conn)
	m := s.m
	m.mu.Lock()
	r := s.started[pid]
	if r == nil || r.phase != phaseStarted {
		m.mu.Unlock()
		msg := "no redirected exec for this stub"
		conn.Write(append(Encode(Exit{ID: zeroProcessID, Error: &msg}), '\n'))
		return
	}
	delete(s.started, pid)
	s.forget(r.watch)
	r.spawn.ID = newProcessID()
	link := &stubLink{s: s, id: r.spawn.ID, toStub: newOutbox[Frame](), family: r.family, began: r.began, probe: r.probe}
	s.stubs[pid] = true
	m.routes[link.id] = link
	m.tally.redirected++
	m.mu.Unlock()
	go func() {
		// The writer returns after the exit frame; the stub reads to end of file and then ends.
		frameWriter(link.toStub, conn)
		conn.CloseWrite()
	}()
	link.toStub.push(r.spawn)
	m.toHub.push(r.spawn)
	err := frameReader(conn, func(f Frame) {
		switch v := f.(type) {
		case Signal:
			m.toHub.push(Signal{ID: link.id, Signal: v.Signal})
		case Credit:
			m.toHub.push(Credit{ID: link.id, FD: v.FD, Bytes: v.Bytes})
		case Closed:
			m.toHub.push(Closed{ID: link.id, FD: v.FD})
		}
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "fabric-span: stub %d: %v\n", pid, err)
	}
	m.mu.Lock()
	delete(s.stubs, pid)
	gone := !link.exited
	m.mu.Unlock()
	if gone {
		// The stub died before its process ended. Its process must not outlive it, and no one reads its output.
		m.toHub.push(Signal{ID: link.id, Signal: int(syscall.SIGKILL)})
		m.toHub.push(Closed{ID: link.id, FD: 1})
		m.toHub.push(Closed{ID: link.id, FD: 2})
	}
}
