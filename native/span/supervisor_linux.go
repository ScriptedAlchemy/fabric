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
	mem       *os.File
	addr      uint64
	saved     []byte
	spawn     Spawn // the original exec; the id is assigned when the stub checks in
	family    uint64
	began     time.Time
	probe     bool
	declared  bool // the process runs a declared heavy job, counted in heavyRemote until it exits
}

// supervisor places the execs of supervised processes. One per member; one listener per supervised process.
type supervisor struct {
	m           *member
	stub        *stubFile
	stubID      [2]uint64 // device and inode of the stub file, as a caller must see it
	sock        net.Listener
	inspections chan struct{} // bounds work across all listeners on this member
	familySeed  maphash.Seed

	// Guarded by m.mu.
	launchers   map[int]bool                   // tgids whose next exec is the root command's own
	stubs       map[int]bool                   // tgids of stubs that have checked in; their exec is local
	rewritten   map[int]*redirect              // by the exec's tid
	started     map[int]*redirect              // by tgid, which the stub's pid becomes
	pending     int                            // redirected processes that have not exited
	unpushed    int                            // redirected execs whose spawn has not gone to the hub, and have not exited
	pushed      int                            // spawn frames sent to the hub; the hub counts them in the order it receives them
	unacked     map[int]struct{}               // numbers of spawns sent to the hub that no capacity frame has counted, and have not exited
	rootStdio   map[string]map[string]struct{} // pipe identities by root command
	local       map[int]*localExec             // processes kept here by load whose family the cost model learns, by tgid
	heavy       int                            // tracked local processes that run a declared heavy job
	heavyRemote int                            // redirected processes that run a declared heavy job and have not exited
	runnable    int                            // runnable tasks the guest showed at the last reading
	readAt      time.Time                      // when the last reading was claimed
	kept        map[int]uint64                 // processes kept here by load since the last reading, by tgid, each with the number of its keeping
	keptSeq     uint64                         // keepings numbered so far; a reading drops those numbered before it began
	costs       placementCosts
	watches     map[int32]exitWatch
	nextWatch   int32
	exits       int // epoll instance that reports when a watched task exits; open for the member's life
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
		familySeed: maphash.MakeSeed()}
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
	stubData := shimStubBytes
	if runtime.GOARCH != "arm64" || len(stubData) < 64 {
		stubData, err = os.ReadFile("/proc/self/exe")
		if err != nil {
			sock.Close()
			syscall.Close(exits)
			return nil, err
		}
	}
	stub, err := mountStubFile(stubData, s.opened)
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
	return s, nil
}

func (s *supervisor) close() {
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
func (s *supervisor) track(tgid int, family uint64, declared bool) {
	exec := &localExec{family: family, started: time.Now(), declared: declared}
	if old := s.local[tgid]; old != nil {
		if w, ok := s.watches[old.watch]; ok && !exited(w.pidfd) {
			exec.watch = old.watch
			// A job stays declared through the execs of its process.
			if !old.declared && declared {
				s.heavy++
			}
			exec.declared = old.declared || declared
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
		if exec.declared {
			s.heavy++
		}
	}
}

// untrack stops counting a process, here and in the runnable tasks kept since the last reading. The caller holds m.mu.
func (s *supervisor) untrack(tgid int) {
	if exec := s.local[tgid]; exec != nil {
		delete(s.local, tgid)
		delete(s.kept, tgid)
		if exec.declared {
			s.heavy--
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
	s.unpushed--
	if r.declared {
		s.heavyRemote--
	}
	if r.probe {
		s.costs.probeFamily = 0
	}
}

// pushSpawn queues a redirected process's spawn for its stub and then sends it to the hub. The stub's copy goes first: the
// process's output and exit can come back as soon as the hub has the spawn, and a stub that reads one of them before its
// spawn ends with status 255. It gives the spawn the number the hub will count it by, since the hub counts the spawns it
// receives in this order. The caller holds m.mu, so that the order of the numbers is the order of the sends.
func (s *supervisor) pushSpawn(link *stubLink, spawn Spawn) {
	link.toStub.push(spawn)
	s.pushed++
	link.seq = s.pushed
	s.unpushed--
	if s.unacked == nil {
		s.unacked = map[int]struct{}{}
	}
	s.unacked[link.seq] = struct{}{}
	s.m.toHub.push(spawn)
}

// acknowledge takes the spawns a capacity frame already counted out of the execs the origin still counts itself. The
// hub built the frame after it routed the first routed spawns, and its readings and its own count of what it sent include
// them. The caller holds m.mu.
func (s *supervisor) acknowledge(routed int) {
	for seq := range s.unacked {
		if seq <= routed {
			delete(s.unacked, seq)
		}
	}
}

// unreported is the execs sent to other members that the last capacity frame cannot include: those not yet at the hub,
// and those it routed after it built the frame, less those that have exited. The caller holds m.mu.
func (s *supervisor) unreported() int { return s.unpushed + len(s.unacked) }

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
	fds, err := newPipes(sp.Stdin, 0)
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
	r, d, _, refused := s.decide(listener, n, tid, root)
	m := s.m
	resp := seccompResp{ID: n.ID, Flags: notifFlagContinue}
	if d.Where == Refused {
		// The exec fails in its caller as one the kernel refused, after a line that says why. Nothing was written to the
		// caller's memory, and the task must still be the one that asked.
		resp = seccompResp{ID: n.ID, Error: -int32(syscall.EPERM)}
		if ioctlPtr(listener, ioctlNotifIDValid, unsafe.Pointer(&n.ID)) == 0 {
			tellTask(tid, refused)
		}
	}
	m.mu.Lock()
	m.tally.record(d)
	m.mu.Unlock()
	if e := ioctlPtr(listener, ioctlNotifSend, unsafe.Pointer(&resp)); e != 0 && r != nil {
		// A fatal signal ended the caller before the exec was continued. Its memory is no longer its own to write.
		m.mu.Lock()
		s.drop(r)
		m.mu.Unlock()
	}
}

// tellTask writes one line to a task's stderr. It never waits: a full pipe, or a descriptor that cannot be opened again,
// loses the line.
func tellTask(tid int, line string) {
	fd, err := syscall.Open("/proc/"+strconv.Itoa(tid)+"/fd/2",
		syscall.O_WRONLY|syscall.O_APPEND|syscall.O_NONBLOCK|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return
	}
	syscall.Write(fd, []byte(line+"\n"))
	syscall.Close(fd)
}

// taskFile is the path this process reads a task's file by. A relative name is the task's own, from its directory.
func taskFile(tid int, file string) string {
	task := "/proc/" + strconv.Itoa(tid)
	if path.IsAbs(file) {
		return task + "/root" + file
	}
	return task + "/cwd/" + file
}

// runnableFile reports a regular file with an execute bit. Without one the kernel fails the exec itself.
func runnableFile(full string) bool {
	var st syscall.Stat_t
	return syscall.Stat(full, &st) == nil && st.Mode&syscall.S_IFMT == syscall.S_IFREG && st.Mode&0o111 != 0
}

// decide gathers the facts for one exec and, for a remote placement, writes the stub path into the caller.
// It returns as soon as a gathered fact keeps the exec local, or refuses one that FABRIC_SPAN_TARGET pinned to another
// member. The last result is the line a refused exec's caller reads.
func (s *supervisor) decide(listener int, n *seccompNotif, tid int, root string) (*redirect, Decision, int, string) {
	began := time.Now()
	m := s.m
	facts := ExecFacts{StubPathLen: len(stubPath), CPUs: m.cpus}
	tgid, err := taskStatusField(tid, "Tgid")
	var target, file string
	var peers []string
	settled := func(d Decision) (*redirect, Decision, int, string) {
		if d.Where != Refused {
			return nil, d, tgid, ""
		}
		return nil, d, tgid, refusal(target, file, d.Reason, m.name, peers)
	}
	local := func(r Reason) (*redirect, Decision, int, string) { facts.Blocked = r; return settled(Place(facts)) }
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
	alone := m.capacity <= 0
	peers = m.peers
	m.mu.Unlock()
	pathArg, argvArg, envArg := n.Args[0], n.Args[1], n.Args[2]
	if n.Nr == nrExecveat {
		pathArg, argvArg, envArg = n.Args[1], n.Args[2], n.Args[3]
	}
	mem, err := openTaskMemory(tid)
	if err != nil {
		if alone {
			return local(ReasonNoRemoteSlot)
		}
		return local(ReasonUnreadable)
	}
	r := &redirect{tid: tid, tgid: tgid, mem: mem, addr: pathArg, began: began}
	keep := false
	defer func() {
		if !keep {
			mem.Close()
		}
	}()
	pageSize := os.Getpagesize()
	// The environment comes first. A FABRIC_SPAN_TARGET in it turns every fact that would keep the exec here into a refusal.
	env, envErr := newExecMemory(mem, pageSize).stringArray(envArg)
	if envErr != nil {
		return nil, Decision{Refused, ReasonUnreadable}, tgid, "fabric-span: cannot determine the target from this exec's environment"
	}
	target = targetFromEnv(env)
	facts.Pin = resolvePin(target, m.name, peers)
	pinned := facts.Pin != PinNone
	if pinned {
		if file, err = newExecMemory(mem, pageSize).cString(pathArg); err != nil {
			return local(ReasonUnreadable)
		}
		named := n.Nr != nrExecveat || n.Args[4] == 0 && (int32(n.Args[0]) == atFdcwd || path.IsAbs(file))
		if named && !runnableFile(taskFile(tid, file)) {
			// The kernel fails this exec itself, so it runs nowhere and a caller that searches PATH moves on unremarked.
			facts.Pin = PinNone
		} else if facts.Pin != PinRemote {
			return settled(Place(facts))
		}
	}
	// Without a peer, continue the original syscall without reading its arguments or descriptors. The kernel still
	// checks the exec, exactly as on the host.
	if alone {
		return local(ReasonNoRemoteSlot)
	}
	// Flags alone are enough to rule these out; no need to read the path.
	if n.Nr == nrExecveat && n.Args[4] != 0 {
		return local(ReasonExecAt)
	}
	if !pinned {
		if file, err = newExecMemory(mem, pageSize).cString(pathArg); err != nil {
			return local(ReasonUnreadable)
		}
	}
	// Every execveat flag fails the stub's exec, or answers for the stub file, before the kernel opens it: unknown flags
	// give EINVAL on 6.12, AT_EXECVE_CHECK returns after the open on 7.3, and AT_SYMLINK_NOFOLLOW judges the wrong file.
	if n.Nr == nrExecveat && int32(n.Args[0]) != atFdcwd && !path.IsAbs(file) {
		return local(ReasonExecAt)
	}
	if isDevTerminalHelper(tid, file) {
		return local(ReasonAgent)
	}
	// An exec after setuid past RLIMIT_NPROC fails with EAGAIN before the open.
	if flags, err := taskFlags(tid); err != nil || flags&pfNprocExceeded != 0 {
		return local(ReasonNproc)
	}
	facts.PathLen = len(file)
	if facts.Pin == PinNone {
		facts.Preference = preferenceFromEnv(env)
		if facts.Preference == PreferLocal {
			return local(ReasonOptOut)
		}
	}
	facts.StdinTTY = stdinIsTerminal(tid)
	facts.InheritsDescriptor = inheritsDescriptor(tid) ||
		slices.ContainsFunc(env, func(entry string) bool { return strings.HasPrefix(entry, "NODE_CHANNEL_FD=") })
	if reason := facts.blocked(); reason != "" {
		return local(reason)
	}
	var targets [3]string
	fdPath := "/proc/" + strconv.Itoa(tid) + "/fd/"
	for fd := range targets {
		targets[fd], err = os.Readlink(fdPath + strconv.Itoa(fd))
		if err != nil {
			return local(ReasonUnreadable)
		}
	}
	sockets := 0
	if useStaticStartShim() {
		sockets = relayableSocketStdio(tid, targets)
	}
	facts.SocketStdio = sockets != 0
	facts.StdioPipe, facts.Blocked = s.stdioRestrictions(root, targets, sockets)
	if reason := facts.blocked(); reason != "" {
		return local(reason)
	}
	stdin := placedStdin(tid)
	if sockets&1 != 0 {
		stdin = StdinStream
	}
	if stdin == "" {
		return local(ReasonStdin)
	}
	argvMem := newExecMemory(mem, pageSize)
	r.family = execFamily(s.familySeed, file, argvMem, argvArg)
	hint := costHintFromEnv(env)
	facts.Declared = s.declares(hint, env, func() (string, bool) { return startCostEntry(tgid) })
	// A pinned exec goes to its member whatever the load, and takes no part in the cost model's probes.
	d := Decision{Remote, ReasonTarget}
	if facts.Pin != PinRemote {
		s.refreshLoad(time.Now(), readRunnable)
		m.mu.Lock()
		d, _ = s.place(facts, tgid, r.family, hint, true)
		m.mu.Unlock()
		if d.Where == Local {
			return nil, d, tgid, ""
		}
	}
	program, resolved, ok := s.program(tid, file)
	if !ok {
		return local(ReasonNotRunnable)
	}
	// A process placed on another member starts in that member's own namespaces. It would leave a sandbox its caller built
	// with unshare: its private mounts, its PID namespace and the rest. The stub also finds this supervisor through an
	// abstract socket, which exists only in this network namespace.
	if foreignNamespace(tid) != "" {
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
	env = remoteTerminalEnv(env)
	if strings.HasPrefix(resolved, "/dev/shm/") || mentionsPath("/dev/shm", cwd, program, argv, env) {
		return local(ReasonDevShm)
	}
	if m.diskScratch && (strings.HasPrefix(resolved, localScratch+"/") || mentionsPath(localScratch, cwd, program, argv, env)) {
		return local(ReasonLocalScratch)
	}
	if m.diskScratch && hasScratchArgument(tid, argv[1:]) {
		return local(ReasonLocalScratch)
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
	r.spawn.Sockets = sockets
	r.spawn.Root = root
	if facts.Pin == PinRemote {
		r.spawn.Target = target
	}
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
	if facts.Pin != PinRemote {
		d, r.probe = s.place(facts, tgid, r.family, hint, false)
		if d.Where == Local {
			syscall.Close(r.pidfd)
			return nil, d, tgid, ""
		}
	}
	r.saved = make([]byte, len(stubPath)+1)
	if _, err := mem.ReadAt(r.saved, int64(pathArg)); err != nil {
		syscall.Close(r.pidfd)
		return local(ReasonUnreadable)
	}
	if string(r.saved) != (file + "\x00")[:len(r.saved)] {
		syscall.Close(r.pidfd)
		return local(ReasonUnreadable)
	}
	if _, err := mem.WriteAt(append([]byte(stubPath), 0), int64(pathArg)); err != nil {
		syscall.Close(r.pidfd)
		return local(ReasonUnreadable)
	}
	keep = true
	s.rewritten[tid] = r
	s.countRedirect(r, tgid, facts, d)
	r.watch = s.onExit(r.pidfd, false, func() { s.drop(r) })
	return r, d, tgid, ""
}

// declares reports whether an exec with this hint starts a heavy job, under the floor the measured overhead sets now.
func (s *supervisor) declares(hint costHint, env []string, start func() (string, bool)) bool {
	if hint.cpu <= 0 {
		return false
	}
	s.m.mu.Lock()
	floor := s.costs.heavyFloor()
	s.m.mu.Unlock()
	return declaresHeavyJob(hint, floor, env, start)
}

// countRedirect counts a process whose exec was rewritten to run the stub. A job that was declared stays declared when a
// later exec of its process moves it. The caller holds m.mu.
func (s *supervisor) countRedirect(r *redirect, tgid int, facts ExecFacts, d Decision) {
	r.declared = facts.Declared
	if exec := s.local[tgid]; exec != nil && exec.declared {
		r.declared = true
	}
	s.pending++
	s.unpushed++
	if r.declared {
		s.heavyRemote++
	}
	s.untrack(tgid)
	delete(s.kept, tgid) // a process that was not tracked still stops counting here
	if r.probe {
		s.costs.startProbe(r.family)
	} else if facts.Preference == PreferAny && d.Reason != ReasonDeclaredRemote && d.Reason != ReasonTarget {
		s.costs.update(r.family, func(c *familyCost) { c.warm = true })
	}
}

// place checks current capacity and counts a local decision while the member lock is held.
func (s *supervisor) place(facts ExecFacts, tgid int, family uint64, hint costHint, first bool) (Decision, bool) {
	// A process that execs again is one process, and the exec being decided is not load on its own origin.
	_, counted := s.kept[tgid]
	facts.Running, facts.RemoteRunning, facts.RemoteCapacity = s.runnable+len(s.kept), s.m.remoteRunning+s.unreported(), s.m.capacity
	if counted {
		facts.Running--
	}
	facts.HeavyLocal, facts.HeavyRemote = s.heavy, s.heavyRemote
	if exec := s.local[tgid]; exec != nil && exec.declared {
		facts.HeavyLocal--
	}
	d, probe := s.costs.decide(facts, family, hint, first)
	if countsAsLoad(d.Reason) {
		// track comes first: when the pid names a new process it untracks the old one, which takes the pid out of kept.
		if family != 0 || facts.Declared {
			s.track(tgid, family, facts.Declared)
		}
		if s.kept == nil {
			s.kept = map[int]uint64{}
		}
		// A process kept again is numbered again: it is stopped at this exec, so a reading in flight may not show it.
		s.keptSeq++
		s.kept[tgid] = s.keptSeq
	}
	return d, probe
}

func execFamily(seed maphash.Seed, file string, mem *execMemory, argvAddr uint64) uint64 {
	kind := execFamilyKind(file)
	if kind == "" {
		return hashExecFamily(seed, file, kind, nil)
	}
	argv, err := mem.stringArrayPrefix(argvAddr, 3)
	if err != nil {
		return 0
	}
	return hashExecFamily(seed, file, kind, argv)
}

// stdioRestrictions distinguishes a pipeline from a socket whose endpoint cannot be recreated.
func (s *supervisor) stdioRestrictions(root string, targets [3]string, sockets int) (pipeline bool, blocked Reason) {
	s.m.mu.Lock()
	defer s.m.mu.Unlock()
	identities := s.rootStdio[root]
	for fd := 1; fd <= 2; fd++ {
		if sockets&(1<<fd) != 0 {
			continue
		}
		target := targets[fd]
		socket := strings.HasPrefix(target, "socket:")
		if !socket && !strings.HasPrefix(target, "pipe:") {
			continue
		}
		_, rootOwned := identities[target]
		if socket && !rootOwned {
			return false, ReasonPipeline
		}
		pipeline = pipeline || !rootOwned
	}
	return pipeline, ""
}

func hasScratchArgument(tid int, args []string) bool {
	const pathOnly = 0x200000 // Linux O_PATH resolves the name without opening a device or blocking on a FIFO.
	root := "/proc/" + strconv.Itoa(tid) + "/root"
	for _, arg := range args {
		if !path.IsAbs(arg) {
			continue
		}
		fd, err := syscall.Open(root+arg, pathOnly|syscall.O_CLOEXEC, 0)
		if err != nil {
			continue
		}
		target, err := os.Readlink("/proc/self/fd/" + strconv.Itoa(fd))
		syscall.Close(fd)
		if err == nil && (target == localScratch || strings.HasPrefix(target, localScratch+"/")) {
			return true
		}
	}
	return false
}

func mentionsPath(dir, cwd, file string, argv, env []string) bool {
	namesDir := func(value string) bool { return strings.Contains(value, dir) }
	return namesDir(cwd) || namesDir(file) || slices.ContainsFunc(argv, namesDir) || slices.ContainsFunc(env, namesDir)
}

func allText(values ...string) bool {
	for _, v := range values {
		if !utf8.ValidString(v) {
			return false
		}
	}
	return true
}

func (s *supervisor) program(tid int, file string) (string, string, bool) {
	task := "/proc/" + strconv.Itoa(tid)
	var st syscall.Stat_t
	if syscall.Stat(task+"/root"+stubPath, &st) != nil || st.Dev != s.stubID[0] || st.Ino != s.stubID[1] {
		return "", "", false
	}
	// BusyBox invokes applets through /proc/self/exe, which refers to the caller.
	if file == "/proc/self/exe" {
		exe, err := os.Readlink(task + "/exe")
		if err != nil {
			return "", "", false
		}
		file = exe
	} else if strings.HasPrefix(path.Clean(file), "/proc/") {
		return "", "", false
	}
	full := taskFile(tid, file)
	if !runnableFile(full) {
		return "", "", false
	}
	f, err := os.Open(full)
	if err != nil {
		return "", "", false
	}
	defer f.Close()
	head := make([]byte, 4)
	if n, _ := f.Read(head); n < 2 || (!bytes.Equal(head, []byte("\x7fELF")) && !bytes.HasPrefix(head, []byte("#!"))) {
		return "", "", false
	}
	resolved, err := os.Readlink("/proc/self/fd/" + strconv.Itoa(int(f.Fd())))
	return file, resolved, err == nil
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
	r.mem.WriteAt(r.saved, int64(r.addr))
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
	s        *supervisor
	id       string
	toStub   *outbox[Frame]
	exited   bool
	family   uint64
	began    time.Time
	probe    bool
	declared bool
	pid      int    // the stub's process
	target   string // the member FABRIC_SPAN_TARGET pinned the process to, or ""
	seq      int    // the number the hub counts the spawn by, from pushSpawn
	stats    Stats
	statsAt  time.Time
}

func (l *stubLink) deliver(f Frame) {
	switch v := f.(type) {
	case Out, OutEnd, Credit, InEnd:
		l.toStub.push(f)
	case Stats:
		l.s.m.mu.Lock()
		l.stats, l.statsAt = v, time.Now()
		l.s.m.mu.Unlock()
		l.toStub.push(f)
	case Exit:
		m := l.s.m
		refused := ""
		m.mu.Lock()
		if l.target != "" && v.Error != nil {
			// A process that did not start is one its stub runs here. A pinned one runs on its member or nowhere, so its
			// stub ends as a command that could not be run, after a line that says why.
			if l.s.stubs[l.pid] {
				refused = "fabric-span: FABRIC_SPAN_TARGET=" + l.target + ": the process did not start on that member: " + *v.Error
			}
			status := 126
			v = Exit{ID: v.ID, Status: &status}
			f = v
		}
		if !l.exited {
			l.exited = true
			l.s.pending--
			delete(l.s.unacked, l.seq)
			if l.declared {
				l.s.heavyRemote--
			}
			if l.probe {
				l.s.costs.probeFamily = 0
			}
			if v.Status != nil && *v.Status == 0 && !l.statsAt.IsZero() {
				millis := func(ms float64) time.Duration {
					return time.Duration(min(ms, float64(time.Hour/time.Millisecond)) * float64(time.Millisecond))
				}
				l.s.costs.observeRemote(l.family, l.statsAt.Sub(l.began),
					millis(l.stats.ElapsedMs), millis(l.stats.UserMs+l.stats.SystemMs), l.probe)
			}
			delete(m.routes, l.id)
		}
		m.mu.Unlock()
		if refused != "" {
			tellTask(l.pid, refused)
		}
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
	link := &stubLink{s: s, id: r.spawn.ID, toStub: newOutbox[Frame](), family: r.family, began: r.began, probe: r.probe, declared: r.declared,
		pid: pid, target: r.spawn.Target}
	s.stubs[pid] = true
	m.routes[link.id] = link
	m.tally.redirected++
	s.pushSpawn(link, r.spawn)
	m.mu.Unlock()
	go func() {
		// The writer returns after the exit frame; the stub reads to end of file and then ends.
		frameWriter(link.toStub, conn)
		conn.CloseWrite()
	}()
	err := frameReader(conn, func(f Frame) {
		switch v := f.(type) {
		case In, InEnd:
			if r.spawn.Stdin == StdinStream && frameID(f) == link.id {
				m.toHub.push(f)
			}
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
	m.toHub.push(StubDone{ID: link.id})
}
