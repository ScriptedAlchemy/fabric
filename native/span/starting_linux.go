package main

import (
	"os"
	"sync"
	"syscall"
)

// maxStarting bounds how many processes a member starts at once. A start can wait on an exec from an uncached shared
// export, so the frame reader only queues it. Each start in progress holds a forked child and up to seven descriptors.
const maxStarting = 16

// starting is the route of a process from its Spawn frame until it exits. Until the process runs it keeps the frames
// the hub sends for it, in order, then hands them over and forwards later frames under the same lock, so a frame never
// overtakes one held before it. A SIGKILL during the start ends what has been forked so far, and a start that
// succeeds afterwards is killed as it is handed over, before any of its output is read.
type starting struct {
	spawn Spawn
	n     int // the order the member received it in, among its spawns

	mu      sync.Mutex
	held    []Frame
	target  route         // the running process, once it is registered
	killed  bool          // a SIGKILL arrived before the process was registered
	stop    chan struct{} // closed when killed
	cgroup  string        // the cgroup the process starts in, once made
	process *os.Process   // the forked child, once there is one
}

func newStarting(s Spawn) *starting { return &starting{spawn: s, stop: make(chan struct{})} }

func (st *starting) deliver(f Frame) {
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.target != nil {
		st.target.deliver(f)
		return
	}
	if s, ok := f.(Signal); ok && s.Signal == int(syscall.SIGKILL) {
		st.killLocked()
		return
	}
	st.held = append(st.held, f)
}

// kill stops the start if the process has not been handed over yet.
func (st *starting) kill() {
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.target == nil {
		st.killLocked()
	}
}

func (st *starting) killLocked() {
	if st.killed {
		return
	}
	st.killed = true
	close(st.stop)
	if st.cgroup != "" {
		killCgroup(st.cgroup)
	}
	if st.process != nil {
		// The handle signals by pidfd, so a child already reaped is not mistaken for a new process with its pid.
		st.process.Signal(syscall.SIGKILL)
	}
}

// pinned records the cgroup the process will start in and reports whether the start may go on.
func (st *starting) pinned(cgroup string) bool {
	st.mu.Lock()
	defer st.mu.Unlock()
	st.cgroup = cgroup
	return !st.killed
}

// forked records the child a start made, so that a kill reaches it before the start returns.
func (st *starting) forked(process *os.Process) {
	st.mu.Lock()
	defer st.mu.Unlock()
	st.process = process
	if st.killed {
		process.Signal(syscall.SIGKILL)
	}
}

// handOver passes the held frames to the registered process and routes later frames to it. A start killed meanwhile
// kills the process, which then exits as any killed process does.
func (st *starting) handOver(p *proc) {
	st.mu.Lock()
	defer st.mu.Unlock()
	for _, f := range st.held {
		p.deliver(f)
	}
	st.held = nil
	st.target = p
	if st.killed {
		p.deliver(Signal{ID: st.spawn.ID, Signal: int(syscall.SIGKILL)})
	}
}

// enqueue routes a spawn's frames to its start and queues the start for a starter. The caller holds m.mu.
func (m *member) enqueue(s Spawn) {
	if s.Supervise {
		s = rootSpawn(s, m.ownEnv())
	}
	st := newStarting(s)
	m.spawns++
	st.n = m.spawns
	if m.unstarted == nil {
		m.unstarted = map[int]struct{}{}
	}
	m.unstarted[st.n] = struct{}{}
	m.routes[s.ID] = st
	m.startQueue = append(m.startQueue, st)
	if m.starters < maxStarting {
		m.starters++
		m.startersDone.Add(1)
		go m.starter()
	}
}

// starter starts queued processes in order until the queue is empty.
func (m *member) starter() {
	defer m.startersDone.Done()
	for {
		m.mu.Lock()
		if len(m.startQueue) == 0 {
			m.starters--
			m.mu.Unlock()
			return
		}
		st := m.startQueue[0]
		m.startQueue[0] = nil
		m.startQueue = m.startQueue[1:]
		m.mu.Unlock()
		m.start(st)
	}
}

// startStage names the points at which a test's start hook runs.
type startStage int

const (
	startQueued startStage = iota // a starter took the process, and nothing has been made for it yet
	startForked                   // the process exists and has not been handed its frames yet
)

func (m *member) hook(st *starting, stage startStage) {
	if m.startHook != nil {
		m.startHook(st, stage)
	}
}

func (m *member) start(st *starting) {
	m.hook(st, startQueued)
	if st.spawn.Supervise {
		m.startSupervised(st)
	} else {
		m.startPlain(st)
	}
}

// startFailed reports a process that did not start: the error, or a kill when err is nil. Frames held for it are
// dropped, as they are for any process that has exited.
func (m *member) startFailed(st *starting, err error) {
	m.mu.Lock()
	if m.routes[st.spawn.ID] == route(st) {
		delete(m.routes, st.spawn.ID)
	}
	delete(m.unstarted, st.n)
	m.mu.Unlock()
	if err != nil {
		exit := exitError(st.spawn.ID, err)
		exit.NeverStarted = true
		m.toHub.push(exit)
		return
	}
	sig := int(syscall.SIGKILL)
	m.toHub.push(Exit{ID: st.spawn.ID, Signal: &sig})
}

// isKilled reports whether a SIGKILL has reached the start.
func (st *starting) isKilled() bool {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.killed
}

// killStarts kills every start of a root that is still in progress, and every start when root is "". A process that
// already runs is left to its own route and its cgroup.
func (m *member) killStarts(root string) {
	m.mu.Lock()
	var starts []*starting
	for _, r := range m.routes {
		if st, ok := r.(*starting); ok && (root == "" || rootOf(st.spawn) == root) {
			starts = append(starts, st)
		}
	}
	m.mu.Unlock()
	for _, st := range starts {
		st.kill()
	}
}
