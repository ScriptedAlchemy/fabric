package main

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
)

// hubLog records what a member sends the hub.
type hubLog struct {
	mu     sync.Mutex
	cond   sync.Cond
	frames []Frame
}

func (h *hubLog) until(what func([]Frame) bool) []Frame {
	h.mu.Lock()
	defer h.mu.Unlock()
	for !what(h.frames) {
		h.cond.Wait()
	}
	return append([]Frame(nil), h.frames...)
}

func exitOf(frames []Frame, id string) *Exit {
	for _, f := range frames {
		if e, ok := f.(Exit); ok && e.ID == id {
			return &e
		}
	}
	return nil
}

func outputOf(frames []Frame, id string, fd int) string {
	var b strings.Builder
	for _, f := range frames {
		if o, ok := f.(Out); ok && o.ID == id && o.FD == fd {
			b.Write(o.Data)
		}
	}
	return b.String()
}

func exitSeen(id string) func([]Frame) bool {
	return func(frames []Frame) bool { return exitOf(frames, id) != nil }
}

// gate holds starts in the start hook: each start whose id it names waits at the named stage until released.
type gate struct {
	stage   startStage
	ids     map[string]bool
	entered chan string
	release chan struct{}
}

func newGate(stage startStage, ids ...string) *gate {
	g := &gate{stage: stage, ids: map[string]bool{}, entered: make(chan string, len(ids)), release: make(chan struct{})}
	for _, id := range ids {
		g.ids[id] = true
	}
	return g
}

// testMember is a member without cgroups or a supervisor whose frames to the hub are recorded.
func testMember(t *testing.T, gates ...*gate) (*member, *hubLog) {
	m := &member{name: "test", cpus: 1, toHub: newOutbox[Frame](), routes: map[string]route{}, procs: map[*proc]struct{}{},
		tally: tally{decisions: map[Reason]int{}}}
	m.startHook = func(st *starting, stage startStage) {
		for _, g := range gates {
			if g.stage == stage && g.ids[st.spawn.ID] {
				g.entered <- st.spawn.ID
				<-g.release
			}
		}
	}
	h := &hubLog{}
	h.cond.L = &h.mu
	drained := make(chan struct{})
	go func() {
		defer close(drained)
		m.toHub.drain(func(batch []Frame) error {
			h.mu.Lock()
			h.frames = append(h.frames, batch...)
			h.cond.Broadcast()
			h.mu.Unlock()
			return nil
		})
	}()
	t.Cleanup(func() {
		for _, g := range gates {
			select {
			case <-g.release:
			default:
				close(g.release)
			}
		}
		m.stop()
		m.toHub.close()
		<-drained
	})
	return m, h
}

const runningProcessID = "6e5481bc-4287-54ec-a25e-6c0edd27b95d"

const heldProcessID = "50ea44c4-ab71-56a4-87f1-a50da2746ac5"

const lateProcessID = "9cf6c74d-342f-5baf-8472-925029640ec1"

const missingProcessID = "50a9618c-dca7-5b84-a42a-2c574c71cd70"

func shell(id, script string) Spawn {
	return Spawn{ID: id, Root: wireOtherID, Path: "/bin/sh", Argv: []string{"sh", "-c", script}, Env: []string{"PATH=/usr/bin:/bin"},
		Cwd: "/", Stdin: StdinNull}
}

// withCredentials makes a spawn start through startAs, as every redirected process does.
func withCredentials(s Spawn) Spawn {
	s.Umask = ptrTo(0o022)
	return s
}

func TestHeldStartDoesNotHoldFramesForARunningProcess(t *testing.T) {
	for _, credentials := range []bool{false, true} {
		t.Run("credentials="+strconv.FormatBool(credentials), func(t *testing.T) {
			held := newGate(startQueued, heldProcessID)
			m, hub := testMember(t, held)
			const total = initialCredit + 100_000
			running := shell(runningProcessID, `trap 'echo usr1 >&2; exit 0' USR1; head -c `+strconv.Itoa(total)+` /dev/zero; while :; do sleep 0.01; done`)
			later := shell(heldProcessID, "echo started")
			if credentials {
				running, later = withCredentials(running), withCredentials(later)
			}
			m.handle(running)
			hub.until(func(f []Frame) bool { return len(outputOf(f, runningProcessID, 1)) == initialCredit })

			// The reader returns from the spawn while its start is held, and delivers credit and a signal to the
			// process already running.
			m.handle(later)
			<-held.entered
			m.handle(Credit{ID: runningProcessID, FD: 1, Bytes: initialCredit})
			hub.until(func(f []Frame) bool { return len(outputOf(f, runningProcessID, 1)) == total })
			m.handle(Signal{ID: runningProcessID, Signal: int(syscall.SIGUSR1)})
			frames := hub.until(exitSeen(runningProcessID))
			if e := exitOf(frames, runningProcessID); e.Status == nil || *e.Status != 0 || !strings.HasSuffix(outputOf(frames, runningProcessID, 2), "usr1\n") {
				t.Fatalf("the running process did not handle its signal: %+v, stderr %q", e, outputOf(frames, runningProcessID, 2))
			}
			if outputOf(frames, heldProcessID, 1) != "" || exitOf(frames, heldProcessID) != nil {
				t.Fatal("the held start ran before it was released")
			}

			close(held.release)
			frames = hub.until(exitSeen(heldProcessID))
			if e := exitOf(frames, heldProcessID); e.Status == nil || *e.Status != 0 || outputOf(frames, heldProcessID, 1) != "started\n" {
				t.Fatalf("the released start: %+v, stdout %q", e, outputOf(frames, heldProcessID, 1))
			}
		})
	}
}

func TestFramesSentDuringStartArriveInOrder(t *testing.T) {
	held := newGate(startForked, "cat")
	m, hub := testMember(t, held)
	cat := Spawn{ID: "cat", Root: "root", Path: "/bin/cat", Argv: []string{"cat"}, Env: []string{}, Cwd: "/", Stdin: StdinStream}
	m.handle(cat)
	<-held.entered
	for _, s := range []string{"one ", "two ", "three"} {
		m.handle(In{ID: "cat", Data: []byte(s)})
	}
	m.handle(InEnd{ID: "cat"})
	close(held.release)
	frames := hub.until(exitSeen("cat"))
	if e := exitOf(frames, "cat"); e.Status == nil || *e.Status != 0 || outputOf(frames, "cat", 1) != "one two three" {
		t.Fatalf("got %+v and stdout %q, want status 0 and the input in order", e, outputOf(frames, "cat", 1))
	}
	credited := int64(0)
	for _, f := range frames {
		if c, ok := f.(Credit); ok && c.ID == "cat" && c.FD == 0 {
			credited += c.Bytes
		}
	}
	if credited != int64(len("one two three")) {
		t.Errorf("credited %d bytes of stdin, want %d", credited, len("one two three"))
	}
}

func TestKillDuringStartStartsNothing(t *testing.T) {
	dir := t.TempDir()
	held := newGate(startQueued, "own", "of-root")
	m, hub := testMember(t, held)
	own := shell("own", "touch "+filepath.Join(dir, "own"))
	ofRoot := shell("of-root", "touch "+filepath.Join(dir, "of-root"))
	ofRoot.Root = "other-root"
	m.handle(own)
	m.handle(ofRoot)
	<-held.entered
	<-held.entered
	// One is killed by its own id, as the hub kills a placed process; the other by its root's, which has no route
	// on this member.
	m.handle(Signal{ID: "own", Signal: int(syscall.SIGKILL)})
	m.handle(Signal{ID: "other-root", Signal: int(syscall.SIGKILL)})
	close(held.release)
	for _, id := range []string{"own", "of-root"} {
		frames := hub.until(exitSeen(id))
		if e := exitOf(frames, id); e.Signal == nil || *e.Signal != int(syscall.SIGKILL) {
			t.Errorf("%s: got %+v, want a kill", id, e)
		}
		if _, err := os.Stat(filepath.Join(dir, id)); !os.IsNotExist(err) {
			t.Errorf("%s ran after it was killed: %v", id, err)
		}
	}
}

func TestKillDuringStartKillsALateSuccess(t *testing.T) {
	for _, credentials := range []bool{false, true} {
		t.Run("credentials="+strconv.FormatBool(credentials), func(t *testing.T) {
			held := newGate(startForked, lateProcessID)
			m, hub := testMember(t, held)
			// The background sleep holds stdout, so the exit is reported only once it has ended too.
			late := shell(lateProcessID, "sleep 1000 & sleep 1000; wait")
			if credentials {
				late = withCredentials(late)
			}
			m.handle(late)
			<-held.entered
			m.handle(Signal{ID: lateProcessID, Signal: int(syscall.SIGKILL)})
			close(held.release)
			frames := hub.until(exitSeen(lateProcessID))
			if e := exitOf(frames, lateProcessID); e.Signal == nil || *e.Signal != int(syscall.SIGKILL) {
				t.Fatalf("got %+v, want the started process killed", e)
			}
		})
	}
}

func TestStartErrorDropsHeldFrames(t *testing.T) {
	for _, credentials := range []bool{false, true} {
		t.Run("credentials="+strconv.FormatBool(credentials), func(t *testing.T) {
			held := newGate(startQueued, missingProcessID)
			m, hub := testMember(t, held)
			missing := shell(missingProcessID, "")
			missing.Path = "/nonexistent/program"
			if credentials {
				missing = withCredentials(missing)
			}
			m.handle(missing)
			<-held.entered
			m.handle(Signal{ID: missingProcessID, Signal: int(syscall.SIGUSR1)})
			m.handle(Credit{ID: missingProcessID, FD: 1, Bytes: 10})
			close(held.release)
			frames := hub.until(exitSeen(missingProcessID))
			if e := exitOf(frames, missingProcessID); e.Error == nil || !strings.Contains(*e.Error, "no such file") {
				t.Fatalf("got %+v, want the exec's error", e)
			}
			m.mu.Lock()
			_, routed := m.routes[missingProcessID]
			m.mu.Unlock()
			if routed {
				t.Error("a process that did not start keeps its route")
			}
		})
	}
}

func TestStartsAreBoundedAndStopEndsThem(t *testing.T) {
	dir := t.TempDir()
	const queued = 4
	ids := make([]string, maxStarting+queued)
	for i := range ids {
		ids[i] = "p" + strconv.Itoa(i)
	}
	held := newGate(startQueued, ids...)
	m, hub := testMember(t, held)
	m.handle(shell(runningProcessID, "sleep 1000"))
	for _, id := range ids {
		m.handle(shell(id, "touch "+filepath.Join(dir, id)))
	}
	for range maxStarting {
		<-held.entered
	}
	m.mu.Lock()
	starters, waiting := m.starters, len(m.startQueue)
	var starts []*starting
	for _, id := range ids {
		starts = append(starts, m.routes[id].(*starting))
	}
	m.mu.Unlock()
	if starters != maxStarting || waiting != queued {
		t.Fatalf("%d starters with %d spawns waiting, want %d and %d", starters, waiting, maxStarting, queued)
	}

	stopped := make(chan struct{})
	go func() { m.stop(); close(stopped) }()
	for _, st := range starts {
		<-st.stop
	}
	close(held.release)
	<-stopped
	frames := hub.until(func(f []Frame) bool {
		for _, id := range append(ids, runningProcessID) {
			if exitOf(f, id) == nil {
				return false
			}
		}
		return true
	})
	for _, id := range append(ids, runningProcessID) {
		if e := exitOf(frames, id); e.Signal == nil || *e.Signal != int(syscall.SIGKILL) {
			t.Errorf("%s: got %+v, want a kill", id, e)
		}
		if _, err := os.Stat(filepath.Join(dir, id)); !os.IsNotExist(err) {
			t.Errorf("%s ran after the member stopped: %v", id, err)
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.routes) != 0 || len(m.procs) != 0 || m.starters != 0 {
		t.Errorf("after stop: %d routes, %d processes, %d starters", len(m.routes), len(m.procs), m.starters)
	}
}
