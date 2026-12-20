package main

import (
	"fmt"
	"io"
	"os/exec"
	"reflect"
	"syscall"
	"testing"
	"time"
)

func TestParseRunnableTakesOffTheReadingThread(t *testing.T) {
	for _, c := range []struct {
		name string
		data string
		want int
		ok   bool
	}{
		{"three runnable, one of them the reader", "0.50 0.40 0.30 3/512 1234\n", 2, true},
		{"only the reader", "0.00 0.00 0.00 1/90 7\n", 0, true},
		{"more runnable tasks than any guest has vCPUs", "9.00 8.00 7.00 41/700 99\n", 40, true},
		{"no reader among the running", "0.00 0.00 0.00 0/90 7\n", 0, false},
		{"no separator", "0.00 0.00 0.00 3 7\n", 0, false},
		{"short file", "0.00 0.00\n", 0, false},
		{"garbage", "a b c x/y d\n", 0, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got, ok := parseRunnable([]byte(c.data)); got != c.want || ok != c.ok {
				t.Fatalf("got %d %v, want %d %v", got, ok, c.want, c.ok)
			}
		})
	}
}

type loadReader struct{ runnable, reads int }

func (r *loadReader) read() (int, bool) {
	r.reads++
	return r.runnable, true
}

func TestLoadIsReadAtMostOncePerIntervalAndOnlyWithAPeer(t *testing.T) {
	s := &supervisor{m: &member{capacity: 4, cpus: 4}}
	r := &loadReader{runnable: 6}
	now := time.Unix(100, 0)
	s.refreshLoad(now, r.read)
	if r.reads != 1 || s.runnable != 6 {
		t.Fatalf("first decision read %d times and saw %d", r.reads, s.runnable)
	}
	r.runnable = 2
	s.refreshLoad(now.Add(loadReadInterval-1), r.read)
	if r.reads != 1 || s.runnable != 6 {
		t.Fatalf("a decision inside the interval read again: %d reads, %d", r.reads, s.runnable)
	}
	s.kept = map[int]uint64{1: 0, 2: 0, 3: 0}
	s.refreshLoad(now.Add(loadReadInterval), r.read)
	if r.reads != 2 || s.runnable != 2 || len(s.kept) != 0 {
		t.Fatalf("a decision after the interval: %d reads, %d runnable, %d kept since", r.reads, s.runnable, len(s.kept))
	}
	failing := func() (int, bool) { r.reads++; return 0, false }
	s.refreshLoad(now.Add(2*loadReadInterval), failing)
	if s.runnable != 2 {
		t.Fatalf("a failed reading replaced the last one with %d", s.runnable)
	}
	s.m.capacity = 0
	s.refreshLoad(now.Add(time.Hour), r.read)
	if r.reads != 3 {
		t.Fatalf("a member with no peer read the load %d times", r.reads)
	}
}

// A reading clears only the processes kept before it began. One kept while the guest was being read may not be in the
// reading, and clearing it would hand its vCPU to the next exec.
func TestAReadingKeepsAProcessKeptWhileItWasBeingTaken(t *testing.T) {
	s := &supervisor{m: &member{cpus: 2, capacity: 2}}
	now := time.Unix(100, 0)
	hint := costHint{cpu: 5 * time.Second}
	facts := ExecFacts{CPUs: 2, PathLen: 9, StubPathLen: 3}
	sampled, publish, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		s.refreshLoad(now, func() (int, bool) {
			close(sampled)
			<-publish
			return 1, true
		})
	}()
	<-sampled
	// A second inspection inside the interval reads nothing, and keeps a process after the first one sampled.
	s.refreshLoad(now, func() (int, bool) { t.Error("an inspection inside the interval read the guest"); return 0, false })
	s.m.mu.Lock()
	before, _ := s.place(facts, noSuchTask, 0, hint, true)
	s.m.mu.Unlock()
	close(publish)
	<-done
	s.m.mu.Lock()
	defer s.m.mu.Unlock()
	if before.Where != Local || len(s.kept) != 1 {
		t.Fatalf("the process kept during the reading: %+v, %d kept after the reading", before, len(s.kept))
	}
	// The reading shows one runnable task and the process kept after it began is a second, so a two vCPU origin is full.
	if after, _ := s.place(facts, noSuchTask+1, 0, hint, true); after.Where != Remote {
		t.Fatalf("an origin a reading and a process kept during it fill: %+v", after)
	}
}

// A reading drops what was kept before it began by the keeping and not by the pid. A process kept before a reading can
// exit while the guest is being read, and a new process that takes its pid and is kept before the reading returns is not
// in it. Dropping the pid would hand the new process's vCPU to the next exec.
func TestAReadingKeepsAPidReusedWhileItWasBeingTaken(t *testing.T) {
	s := &supervisor{m: &member{cpus: 2, capacity: 2}}
	now := time.Unix(100, 0)
	hint := costHint{cpu: 5 * time.Second}
	facts := ExecFacts{CPUs: 2, PathLen: 9, StubPathLen: 3}
	s.m.mu.Lock()
	first, _ := s.place(facts, noSuchTask, 0, hint, true)
	s.m.mu.Unlock()
	sampled, publish, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		s.refreshLoad(now, func() (int, bool) {
			close(sampled)
			<-publish
			return 1, true
		})
	}()
	<-sampled
	// The first process has exited and its pid names a new one, which is kept while the reading is still out.
	s.m.mu.Lock()
	reused, _ := s.place(facts, noSuchTask, 0, hint, true)
	s.m.mu.Unlock()
	close(publish)
	<-done
	s.m.mu.Lock()
	defer s.m.mu.Unlock()
	if first.Where != Local || reused.Where != Local || len(s.kept) != 1 {
		t.Fatalf("the pid kept again during the reading: %+v then %+v, %d kept after the reading", first, reused, len(s.kept))
	}
	// The reading shows one runnable task and the process that took the pid is a second, so a two vCPU origin is full.
	if after, _ := s.place(facts, noSuchTask+1, 0, hint, true); after.Where != Remote {
		t.Fatalf("an origin a reading and a process kept during it fill: %+v", after)
	}
}

// A reading that was slow to return does not replace a newer one.
func TestAnOlderReadingDoesNotReplaceANewerOne(t *testing.T) {
	s := &supervisor{m: &member{cpus: 4, capacity: 4}}
	now := time.Unix(100, 0)
	sampled, publish, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		s.refreshLoad(now, func() (int, bool) {
			close(sampled)
			<-publish
			return 1, true
		})
	}()
	<-sampled
	// The interval has passed, so a later inspection claims it and publishes before the first one returns.
	s.refreshLoad(now.Add(loadReadInterval), func() (int, bool) { return 3, true })
	close(publish)
	<-done
	if s.runnable != 3 {
		t.Fatalf("the older reading replaced the newer one: %d runnable, want 3", s.runnable)
	}
}

// A process the supervisor kept here stops counting when it exits or when a later exec sends it to another member. Until
// then the next reading would still be waiting to show that it had gone.
func TestAProcessThatExitsOrMovesStopsCountingAsKeptHere(t *testing.T) {
	s := countingSupervisor(t, 1, 1)
	hint := costHint{cpu: time.Second}
	facts := ExecFacts{PathLen: 30, StubPathLen: 19, CPUs: 1}
	place := func(pid int) Decision {
		s.m.mu.Lock()
		defer s.m.mu.Unlock()
		d, _ := s.place(facts, pid, 1, hint, true)
		return d
	}
	exits, moves := sleepingProcess(t), sleepingProcess(t)
	if d := place(exits); d.Where != Local {
		t.Fatalf("an empty one vCPU origin: %+v", d)
	}
	if d := place(moves); d.Where != Remote {
		t.Fatalf("a full one vCPU origin: %+v", d)
	}
	s.m.mu.Lock()
	s.untrack(exits)
	s.m.mu.Unlock()
	if d := place(moves); d.Where != Local {
		t.Errorf("the process that exited still fills the origin: %+v", d)
		s.m.mu.Lock()
		s.kept[moves] = 0
		s.m.mu.Unlock()
	}
	// The same process is now sent away by a later exec. It runs on the peer from then on and no longer here.
	s.m.mu.Lock()
	r := &redirect{tid: moves, tgid: moves, pidfd: -1}
	s.rewritten[moves] = r
	s.countRedirect(r, moves, facts, Decision{Remote, ReasonBusy})
	s.m.mu.Unlock()
	if len(s.kept) != 0 || s.unreported() != 1 {
		t.Fatalf("a process that moved counts %d here and %d sent", len(s.kept), s.unreported())
	}
}

// placeOnce decides one eligible exec of the process tgid as decide does, with the member lock held, and counts a
// redirected process.
func placeOnce(s *supervisor, tgid int, family uint64, hint costHint) Decision {
	s.m.mu.Lock()
	defer s.m.mu.Unlock()
	facts := ExecFacts{PathLen: 30, StubPathLen: 19, CPUs: s.m.cpus}
	d, _ := s.place(facts, tgid, family, hint, true)
	if d.Where == Remote {
		var probe bool
		if d, probe = s.place(facts, tgid, family, hint, false); d.Where == Remote {
			s.pending++
			s.unpushed++
			if probe {
				s.costs.startProbe(family)
			}
		}
	}
	return d
}

// noSuchTask names no process, so a local decision in a test cannot open a pidfd on a real one.
const noSuchTask = 1 << 30

func TestPlacementUsesTheReadingAndWhatWasKeptSince(t *testing.T) {
	s := &supervisor{m: &member{capacity: 4, cpus: 4}}
	r := &loadReader{runnable: 3}
	now := time.Unix(100, 0)
	hint := costHint{cpu: time.Second}
	s.refreshLoad(now, r.read)
	if d := placeOnce(s, noSuchTask, 0, hint); d != (Decision{Local, ReasonFreeCPU}) {
		t.Fatalf("three runnable tasks on four vCPUs: %+v", d)
	}
	// The kept process has not shown in the reading yet, so it still counts.
	if d := placeOnce(s, noSuchTask+1, 0, hint); d != (Decision{Remote, ReasonBusy}) {
		t.Fatalf("three runnable tasks and one kept since: %+v", d)
	}
	if d := placeOnce(s, noSuchTask+2, 0, costHint{local: true}); d != (Decision{Local, ReasonBreakEven}) {
		t.Fatalf("an io hint on a full origin: %+v", d)
	}
	// A reading that shows the load has gone replaces the count of processes kept since the last one.
	r.runnable = 0
	s.refreshLoad(now.Add(loadReadInterval), r.read)
	if len(s.kept) != 0 {
		t.Fatalf("%d kept since the new reading", len(s.kept))
	}
	if d := placeOnce(s, noSuchTask+3, 0, hint); d != (Decision{Local, ReasonFreeCPU}) {
		t.Fatalf("an idle origin: %+v", d)
	}
}

// A burst reaches the supervisor before any reading shows it, and a guest can run more tasks than it has vCPUs. In both
// cases the origin and the peer end with the same number of running processes, whatever the reading was.
func TestBurstEndsWithEqualRunningCountsWhateverTheReadingShows(t *testing.T) {
	for _, reading := range []int{0, 20, 40} {
		t.Run(fmt.Sprintf("%d runnable", reading), func(t *testing.T) {
			s := &supervisor{m: &member{capacity: 20, cpus: 20}}
			s.refreshLoad(time.Unix(100, 0), (&loadReader{runnable: reading}).read)
			remote := 0
			for i := range 80 {
				if placeOnce(s, noSuchTask+i, 1, costHint{cpu: 5 * time.Second}).Where == Remote {
					remote++
				}
			}
			running := s.runnable + len(s.kept)
			if diff := running - s.pending; diff < -1 || diff > 1 || running+s.pending != reading+80 {
				t.Fatalf("reading %d: %d running here and %d outstanding after 80 execs", reading, running, s.pending)
			}
			t.Logf("reading %d: %d execs went remote, %d running here", reading, remote, running)
		})
	}
}

// A shell that execs a wrapper, which execs the program, is one process in the interval. Counted three times it would
// fill a two vCPU member that runs nothing else.
func TestAProcessThatExecsAgainCountsOnce(t *testing.T) {
	s := &supervisor{m: &member{capacity: 2, cpus: 2}}
	s.refreshLoad(time.Unix(100, 0), (&loadReader{runnable: 0}).read)
	hint := costHint{cpu: time.Second}
	for exec := 1; exec <= 3; exec++ {
		if d := placeOnce(s, noSuchTask, 0, hint); d != (Decision{Local, ReasonFreeCPU}) {
			t.Fatalf("exec %d of one process on an empty two vCPU member: %+v", exec, d)
		}
	}
	if len(s.kept) != 1 {
		t.Fatalf("one process counted %d times", len(s.kept))
	}
	// A second process sees the first, and a third sees both.
	if d := placeOnce(s, noSuchTask+1, 0, hint); d != (Decision{Local, ReasonFreeCPU}) {
		t.Fatalf("second process: %+v", d)
	}
	if d := placeOnce(s, noSuchTask+2, 0, hint); d != (Decision{Remote, ReasonBusy}) {
		t.Fatalf("third process on a member two others fill: %+v", d)
	}
}

func TestStartCostEntryReadsTheEnvironmentAProcessStartedWith(t *testing.T) {
	start := func(env ...string) int {
		t.Helper()
		cmd := exec.Command("sh", "-c", "printf R; read -r stop")
		cmd.Env = env
		input, err := cmd.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		output, err := cmd.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = input.Close()
			_ = output.Close()
			_ = cmd.Wait()
		})
		var ready [1]byte
		if _, err := io.ReadFull(output, ready[:]); err != nil {
			t.Fatal(err)
		}
		return cmd.Process.Pid
	}
	job := start("PATH=/usr/bin:/bin", "FABRIC_SPAN_COST=cpu:10m", "HOME=/root")
	plain := start("PATH=/usr/bin:/bin")
	if entry, ok := startCostEntry(job); !ok || entry != "FABRIC_SPAN_COST=cpu:10m" {
		t.Fatalf("the job's entry read %q %v", entry, ok)
	}
	if entry, ok := startCostEntry(plain); !ok || entry != "" {
		t.Fatalf("a process with no hint read %q %v", entry, ok)
	}
	if _, ok := startCostEntry(noSuchTask); ok {
		t.Fatal("read the environment of a process that does not exist")
	}
	s := &supervisor{m: &member{}}
	hint := costHint{cpu: 10 * time.Minute}
	env := []string{"FABRIC_SPAN_COST=cpu:10m"}
	read := func(pid int) func() (string, bool) { return func() (string, bool) { return startCostEntry(pid) } }
	if s.declares(hint, env, read(job)) {
		t.Fatal("a child of the job declared its own hint")
	}
	if !s.declares(hint, env, read(plain)) {
		t.Fatal("a process that started without the hint did not declare it")
	}
}

// countingSupervisor is a supervisor that can track real processes and count redirected ones.
func countingSupervisor(t *testing.T, cpus, capacity int) *supervisor {
	t.Helper()
	exits, err := syscall.EpollCreate1(syscall.EPOLL_CLOEXEC)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { syscall.Close(exits) })
	m := &member{cpus: cpus, capacity: capacity, routes: map[string]route{}}
	return &supervisor{m: m, local: map[int]*localExec{}, watches: map[int32]exitWatch{}, rewritten: map[int]*redirect{}, exits: exits}
}

func sleepingProcess(t *testing.T) int {
	t.Helper()
	cmd := exec.Command("sleep", "3600")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cmd.Process.Kill(); cmd.Wait() })
	return cmd.Process.Pid
}

// placeAs places one exec the way decide does once it has the facts, and counts a redirect.
func placeAs(s *supervisor, tgid int, family uint64, hint costHint, facts ExecFacts) (Decision, *redirect) {
	s.m.mu.Lock()
	defer s.m.mu.Unlock()
	d, probe := s.place(facts, tgid, family, hint, true)
	if d.Where != Remote {
		return d, nil
	}
	if d, probe = s.place(facts, tgid, family, hint, false); d.Where != Remote {
		return d, nil
	}
	r := &redirect{tid: tgid, tgid: tgid, pidfd: -1, family: family, probe: probe}
	s.rewritten[tgid] = r
	s.countRedirect(r, tgid, facts, d)
	return d, r
}

func placeDeclared(s *supervisor, tgid int, facts ExecFacts) (Decision, *redirect) {
	return placeAs(s, tgid, 0, costHint{cpu: 10 * time.Minute}, facts)
}

func TestDeclaredJobsSplitByShareAndFreeTheirSlotWhenTheyExit(t *testing.T) {
	for _, c := range []struct {
		name         string
		cpus, remote int
		want         []Reason
		local, away  int
	}{
		{"equal members alternate", 4, 4, []Reason{ReasonDeclaredLocal, ReasonDeclaredRemote, ReasonDeclaredLocal, ReasonDeclaredRemote}, 2, 2},
		{"20 vCPUs here and 40 elsewhere", 20, 40, []Reason{ReasonDeclaredLocal, ReasonDeclaredRemote, ReasonDeclaredRemote,
			ReasonDeclaredLocal, ReasonDeclaredRemote, ReasonDeclaredRemote}, 2, 4},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := countingSupervisor(t, c.cpus, c.remote)
			facts := ExecFacts{PathLen: 30, StubPathLen: 19, CPUs: c.cpus, Declared: true}
			var locals []int
			var redirects []*redirect
			for i, want := range c.want {
				pid := sleepingProcess(t)
				d, r := placeDeclared(s, pid, facts)
				if d.Reason != want {
					t.Fatalf("job %d: %+v, want %s", i+1, d, want)
				}
				if r != nil {
					redirects = append(redirects, r)
				} else {
					locals = append(locals, pid)
				}
			}
			if s.heavy != c.local || s.heavyRemote != c.away || len(s.local) != c.local || s.pending != c.away {
				t.Fatalf("counted %d local, %d tracked, %d remote, %d pending; want %d and %d", s.heavy, len(s.local), s.heavyRemote, s.pending, c.local, c.away)
			}
			// A job that exits on either side frees its slot, so the next declaration goes to that side.
			s.m.mu.Lock()
			s.untrack(locals[0])
			s.m.mu.Unlock()
			if d, r := placeDeclared(s, sleepingProcess(t), facts); d.Reason != ReasonDeclaredLocal || r != nil {
				t.Fatalf("after a local job exited: %+v", d)
			}
			s.m.mu.Lock()
			for _, r := range redirects {
				s.drop(r)
			}
			s.m.mu.Unlock()
			if s.heavyRemote != 0 || s.pending != 0 {
				t.Fatalf("%d remote jobs and %d pending after every redirect ended", s.heavyRemote, s.pending)
			}
			if d, r := placeDeclared(s, sleepingProcess(t), facts); r == nil || d.Reason != ReasonDeclaredRemote {
				t.Fatalf("with the peer empty and the origin full: %+v", d)
			}
		})
	}
}

func TestDeclaredJobStaysDeclaredThroughItsLaterExecsAndWhenItMoves(t *testing.T) {
	s := countingSupervisor(t, 4, 4)
	facts := ExecFacts{PathLen: 30, StubPathLen: 19, CPUs: 4, Declared: true}
	pid := sleepingProcess(t)
	if d, _ := placeDeclared(s, pid, facts); d.Reason != ReasonDeclaredLocal || s.heavy != 1 {
		t.Fatalf("first declaration: %+v, %d declared", d, s.heavy)
	}
	// The job's process execs again with the hint it inherited. That is no new job and does not count twice.
	inherited := facts
	inherited.Declared = false
	if d, _ := placeDeclared(s, pid, inherited); d.Reason != ReasonFreeCPU || s.heavy != 1 || len(s.local) != 1 {
		t.Fatalf("inherited exec: %+v, %d declared, %d tracked", d, s.heavy, len(s.local))
	}
	// The next job sees one declared job here, not two.
	if d, _ := placeDeclared(s, sleepingProcess(t), facts); d.Reason != ReasonDeclaredRemote {
		t.Fatalf("second declaration: %+v", d)
	}
	// If a later exec of the job's process is sent away, the job counts as remote from then on.
	s.m.mu.Lock()
	r := &redirect{tid: pid, tgid: pid, pidfd: -1}
	s.rewritten[pid] = r
	s.countRedirect(r, pid, inherited, Decision{Remote, ReasonBusy})
	s.m.mu.Unlock()
	if s.heavy != 0 || s.heavyRemote != 2 || !r.declared {
		t.Fatalf("after the move: %d local, %d remote, declared %v", s.heavy, s.heavyRemote, r.declared)
	}
}

func TestStubExitEndsTheCountOfADeclaredJobIncludingALostMember(t *testing.T) {
	s := countingSupervisor(t, 4, 4)
	lost := "member lost"
	for _, exit := range []Exit{{ID: "a"}, {ID: "a", Error: &lost}} {
		s.pending, s.heavyRemote = 2, 1
		link := &stubLink{s: s, id: "a", toStub: newOutbox[Frame](), declared: true}
		s.m.routes["a"] = link
		link.deliver(exit)
		if s.pending != 1 || s.heavyRemote != 0 || s.m.routes["a"] != nil {
			t.Fatalf("exit %+v left %d pending and %d declared", exit, s.pending, s.heavyRemote)
		}
	}
	s.pending, s.heavyRemote = 2, 1
	link := &stubLink{s: s, id: "b", toStub: newOutbox[Frame]()}
	s.m.routes["b"] = link
	link.deliver(Exit{ID: "b"})
	if s.pending != 1 || s.heavyRemote != 1 {
		t.Fatalf("an ordinary job's exit changed the declared count: %d pending, %d declared", s.pending, s.heavyRemote)
	}
}

// A burst of 80 execs on a 20 vCPU origin and a 20 vCPU peer, each with FABRIC_SPAN_COST=cpu:5s. The hint is 5 s, so the
// floor decides what the burst does. With the initial 150 ms overhead estimate the floor is 15 s and the hint is only the
// CPU estimate in the break-even comparison. After a remote exit measured a 25 ms overhead the floor is 2.5 s, every exec
// declares a job, and the burst alternates between the members.
func TestBurstOfFiveSecondHintsOnBothSidesOfTheFloor(t *testing.T) {
	hint := costHint{cpu: 5 * time.Second}
	env := []string{"FABRIC_SPAN_COST=cpu:5s"}
	notInherited := func() (string, bool) { return "", true }
	for _, c := range []struct {
		name                string
		setup, deviation    time.Duration
		declared            bool
		wantLocal, wantAway int
	}{
		{"the initial overhead estimate", 0, 0, false, 40, 40},
		{"a measured overhead of 25 ms", 20 * time.Millisecond, 5 * time.Millisecond, true, 40, 40},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := countingSupervisor(t, 20, 20)
			s.costs.setup, s.costs.deviation = c.setup, c.deviation
			reasons := map[Reason]int{}
			for range 80 {
				facts := ExecFacts{PathLen: 30, StubPathLen: 19, CPUs: 20}
				facts.Declared = s.declares(hint, env, notInherited)
				if facts.Declared != c.declared {
					t.Fatalf("declared %v with a floor of %v", facts.Declared, s.costs.heavyFloor())
				}
				// One reading before the burst, and none while it arrives.
				s.refreshLoad(time.Unix(100, 0), func() (int, bool) { return 0, true })
				d, _ := placeAs(s, sleepingProcess(t), 1, hint, facts)
				reasons[d.Reason]++
			}
			local := len(s.kept)
			if local != c.wantLocal || s.pending != c.wantAway {
				t.Fatalf("%d local and %d remote, want %d and %d: %v", local, s.pending, c.wantLocal, c.wantAway, reasons)
			}
			t.Logf("floor %v: %d local, %d remote: %v", s.costs.heavyFloor(), local, s.pending, reasons)
		})
	}
}

// A stub reads its spawn before any other frame of its process, and ends with status 255 otherwise. The hub can answer a
// spawn at once, so the stub's copy is queued before the hub has the spawn.
func TestAStubIsSentItsSpawnBeforeTheHubCanAnswerIt(t *testing.T) {
	s, m := originWithPeers(2)
	link := sendToHub(s, "a")
	// The hub has the spawn, and the process's output and exit come straight back.
	if sent, ok := m.toHub.items[0].(Spawn); len(m.toHub.items) != 1 || !ok || sent.ID != "a" {
		t.Fatalf("the hub was sent %+v", m.toHub.items)
	}
	status := 0
	link.deliver(Out{ID: "a", FD: 1, Data: []byte("x")})
	link.deliver(Exit{ID: "a", Status: &status})
	if len(link.toStub.items) != 3 {
		t.Fatalf("the stub was sent %d frames, want its spawn, the output and the exit", len(link.toStub.items))
	}
	if first, ok := link.toStub.items[0].(Spawn); !ok || first.ID != "a" {
		t.Fatalf("the stub's first frame is %+v, want its spawn", link.toStub.items[0])
	}
}

// sendToHub numbers a redirect's spawn as serveStub does when its stub checks in, and returns its link.
func sendToHub(s *supervisor, id string) *stubLink {
	link := &stubLink{s: s, id: id, toStub: newOutbox[Frame]()}
	s.m.mu.Lock()
	defer s.m.mu.Unlock()
	s.m.routes[id] = link
	s.pushSpawn(link, Spawn{ID: id})
	return link
}

// originWithPeers is an origin of cpus vCPUs that has seen no frame yet.
func originWithPeers(cpus int) (*supervisor, *member) {
	m := &member{cpus: cpus, routes: map[string]route{}, toHub: newOutbox[Frame]()}
	s := &supervisor{m: m, rewritten: map[int]*redirect{}}
	m.sup = s
	return s, m
}

// redirectFrom counts one exec the origin has sent as countRedirect does, before its spawn reaches the hub.
func redirectFrom(s *supervisor, tgid int) {
	r := &redirect{tid: tgid, tgid: tgid, pidfd: -1}
	s.m.mu.Lock()
	s.rewritten[tgid] = r
	s.countRedirect(r, tgid, ExecFacts{}, Decision{Remote, ReasonBusy})
	s.m.mu.Unlock()
}

// An origin with every vCPU busy keeps an eligible exec when its only peer reports itself full, though the origin has
// sent that peer one process. The peer's own children fill it, which a count of the origin's redirects cannot show.
func TestOriginKeepsAnExecWhenItsOnlyPeerReportsItselfFull(t *testing.T) {
	s, m := originWithPeers(4)
	hint := costHint{cpu: time.Second}
	m.handle(Capacity{Remote: 4, Running: 0})
	s.refreshLoadFor(t, 4)
	if d := placeOnce(s, noSuchTask, 0, hint); d != (Decision{Remote, ReasonBusy}) {
		t.Fatalf("a busy origin and an empty peer: %+v", d)
	}
	sendToHub(s, "one")
	if n := s.unreported(); n != 1 {
		t.Fatalf("%d sent that no frame counts", n)
	}
	// The one process the origin sent has started eight workers, and the hub had routed it when it built the frame.
	m.handle(Capacity{Remote: 4, Running: 8, Routed: 1})
	if n := s.unreported(); n != 0 {
		t.Fatalf("a frame that counts the spawn left %d sent that no frame counts", n)
	}
	if d := placeOnce(s, noSuchTask+1, 0, hint); d != (Decision{Local, ReasonLessLoaded}) {
		t.Fatalf("a busy origin and a full peer: %+v", d)
	}
	// The peer's load ends.
	m.handle(Capacity{Remote: 4, Running: 0, Routed: 1})
	if d := placeOnce(s, noSuchTask+2, 0, hint); d != (Decision{Remote, ReasonBusy}) {
		t.Fatalf("a busy origin and a peer that has emptied: %+v", d)
	}
	// What the origin sends before the peer's next reading counts as the peer's load.
	for i := range 4 {
		if d := placeOnce(s, noSuchTask+3+i, 0, hint); d.Where != Remote {
			t.Fatalf("send %d: %+v", i+2, d)
		}
	}
	if n := s.unreported(); n != 5 {
		t.Fatalf("%d sent that no frame counts, want 5", n)
	}
	// Five sent against the five the origin runs: the origin is no heavier than the peer, so it keeps the exec.
	if d := placeOnce(s, noSuchTask+9, 0, hint); d != (Decision{Local, ReasonLessLoaded}) {
		t.Fatalf("after sending as many as the origin runs: %+v", d)
	}
}

func (s *supervisor) refreshLoadFor(t *testing.T, runnable int) {
	t.Helper()
	s.refreshLoad(time.Unix(100, 0), (&loadReader{runnable: runnable}).read)
}

func TestMemberReportsItsLoadOnlyWhileItRunsProcessesOrShowsLoad(t *testing.T) {
	m := &member{routes: map[string]route{"p": nil}, toHub: newOutbox[Frame](), reporting: true}
	ticks := make(chan time.Time)
	readings := make(chan int)
	done := make(chan struct{})
	go func() {
		defer close(done)
		m.reportLoad(func() (int, bool) { return <-readings, true }, ticks)
	}()
	reports := func() (loads []int) {
		m.toHub.mu.Lock()
		defer m.toHub.mu.Unlock()
		for _, f := range m.toHub.items {
			loads = append(loads, f.(Load).Running)
		}
		return
	}
	// A tick takes a reading, and the next tick starts only after the goroutine has finished with the one before.
	tick := func(n int) { ticks <- time.Time{}; readings <- n }
	for _, n := range []int{0, 0} {
		tick(n)
	}
	tick(3)
	tick(3)
	tick(5)
	tick(5)
	if got := reports(); len(got) != 2 || got[0] != 3 || got[1] != 5 {
		t.Fatalf("a quiet member and two readings reported %v", got)
	}
	// The process ends, but the guest still shows load, so the member keeps reading until it shows none.
	m.mu.Lock()
	delete(m.routes, "p")
	m.mu.Unlock()
	tick(2)
	ticks <- time.Time{}
	readings <- 0
	<-done
	if got := reports(); len(got) != 4 || got[2] != 2 || got[3] != 0 {
		t.Fatalf("reports %v, want 3, 5, 2, 0", got)
	}
	if m.reporting {
		t.Fatal("the reporter did not stop once the member ran nothing and had reported zero")
	}
}

func TestTheOriginNeverReportsLoad(t *testing.T) {
	m := &member{toHub: newOutbox[Frame]()}
	m.sup = &supervisor{m: m}
	m.mu.Lock()
	m.startReports()
	m.mu.Unlock()
	if m.reporting {
		t.Fatal("the origin started a load reporter")
	}
}

// A frame from one peer is built without the execs the origin sent to another, which that peer has not reported. The
// frame says no spawn had reached the hub, so the origin keeps counting all three. A full origin of 2 vCPUs, and two
// peers with 4 vCPUs between them that show one task: the three sent make the peers as busy per vCPU as the origin, and
// the origin keeps the exec. Counting only the one task would send it away.
func TestAFrameFromOnePeerKeepsWhatTheOriginSentAnother(t *testing.T) {
	s, m := originWithPeers(2)
	hint := costHint{cpu: time.Second}
	m.handle(Capacity{Remote: 4, Running: 0})
	s.refreshLoadFor(t, 2)
	for tgid := 1; tgid <= 3; tgid++ {
		redirectFrom(s, tgid)
	}
	m.handle(Capacity{Remote: 4, Running: 1})
	if d := placeOnce(s, noSuchTask, 0, hint); d != (Decision{Local, ReasonLessLoaded}) {
		t.Fatalf("a full origin, a peer that shows one task and three execs sent to the other: %+v", d)
	}
}

// A frame counts the spawns the hub had received when it built it, and only those. The frame is built between two
// spawns: its one peer shows one task for the first, and the second is the origin's to count. A full origin of 2 vCPUs
// and a peer of 2: one task from the frame and one from the origin make the peer as busy as the origin.
func TestAFrameBuiltBeforeALaterSpawnReachedTheHubLeavesThatSpawnCounted(t *testing.T) {
	s, m := originWithPeers(2)
	hint := costHint{cpu: time.Second}
	m.handle(Capacity{Remote: 2, Running: 0})
	s.refreshLoadFor(t, 2)
	redirectFrom(s, 1)
	redirectFrom(s, 2)
	sendToHub(s, "one")
	sendToHub(s, "two")
	m.handle(Capacity{Remote: 2, Running: 1, Routed: 1})
	if n := s.unreported(); n != 1 {
		t.Fatalf("%d sent that no frame counts, want the second spawn", n)
	}
	if d := placeOnce(s, noSuchTask, 0, hint); d != (Decision{Local, ReasonLessLoaded}) {
		t.Fatalf("a full origin and a peer that shows one task and has one more on the way: %+v", d)
	}
	m.handle(Capacity{Remote: 2, Running: 2, Routed: 2})
	if n := s.unreported(); n != 0 {
		t.Fatalf("%d sent that no frame counts after both were routed", n)
	}
}

// A spawn leaves the count when it exits, whether or not a frame had counted it. One a frame counted has nothing to take
// out, so another spawn's exit cannot take its place.
func TestAnExitedSpawnLeavesTheCountOfExecsNoFrameCounts(t *testing.T) {
	s, m := originWithPeers(4)
	m.handle(Capacity{Remote: 4, Running: 0})
	var links []*stubLink
	for tgid := 1; tgid <= 3; tgid++ {
		redirectFrom(s, tgid)
		links = append(links, sendToHub(s, fmt.Sprint("p", tgid)))
	}
	m.handle(Capacity{Remote: 4, Running: 1, Routed: 1})
	if n := s.unreported(); n != 2 {
		t.Fatalf("%d sent that no frame counts, want 2", n)
	}
	links[0].deliver(Exit{ID: "p1", Status: ptr(0)})
	if n := s.unreported(); n != 2 {
		t.Fatalf("a spawn the frame counted changed the count to %d", n)
	}
	links[1].deliver(Exit{ID: "p2", Status: ptr(0)})
	if n := s.unreported(); n != 1 {
		t.Fatalf("a spawn no frame counted left %d in the count, want 1", n)
	}
	// An exec that fails before its stub joins was never at the hub.
	redirectFrom(s, 4)
	s.m.mu.Lock()
	s.drop(s.rewritten[4])
	s.m.mu.Unlock()
	if n := s.unreported(); n != 1 {
		t.Fatalf("a dropped exec left %d in the count, want 1", n)
	}
}

// With equal readings on the origin and its peers the origin keeps the exec.
func TestOriginKeepsAnExecWhenItAndItsPeersAreEquallyLoaded(t *testing.T) {
	s, m := originWithPeers(2)
	m.handle(Capacity{Remote: 4, Running: 4})
	s.refreshLoadFor(t, 2)
	if d := placeOnce(s, noSuchTask, 0, costHint{cpu: time.Second}); d != (Decision{Local, ReasonLessLoaded}) {
		t.Fatalf("two running on two vCPUs here and four on four elsewhere: %+v", d)
	}
}

// A report counts the spawns the member had started, in the order it received them, and not one past the first that has
// not started: the reading cannot show a process that is not running. A report whose reading is unchanged still goes
// out when more spawns have started, so that the hub stops counting them itself.
func TestAReportCountsOnlyTheSpawnsThatHaveStarted(t *testing.T) {
	m := &member{routes: map[string]route{"p": nil}, toHub: newOutbox[Frame](), reporting: true, spawns: 3,
		unstarted: map[int]struct{}{2: {}, 3: {}}}
	ticks := make(chan time.Time)
	readings := make(chan int)
	done := make(chan struct{})
	go func() {
		defer close(done)
		m.reportLoad(func() (int, bool) { return <-readings, true }, ticks)
	}()
	tick := func(n int) { ticks <- time.Time{}; readings <- n }
	tick(2)
	m.mu.Lock()
	delete(m.unstarted, 3) // the third started before the second, which is still starting
	m.mu.Unlock()
	tick(2)
	m.mu.Lock()
	delete(m.unstarted, 2)
	m.mu.Unlock()
	tick(2)
	m.mu.Lock()
	delete(m.routes, "p")
	m.mu.Unlock()
	ticks <- time.Time{}
	readings <- 0
	<-done
	m.toHub.mu.Lock()
	defer m.toHub.mu.Unlock()
	var got []Load
	for _, f := range m.toHub.items {
		got = append(got, f.(Load))
	}
	want := []Load{{Running: 2, Started: 1}, {Running: 2, Started: 3}, {Running: 0, Started: 3}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("reports %v, want %v", got, want)
	}
}
