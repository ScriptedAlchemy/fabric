package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/actions/scaleset"
	"github.com/actions/scaleset/listener"
)

// A holder is this program run again, so the tests' own binary has to act as one.
func TestMain(m *testing.M) {
	if len(os.Args) == 3 && os.Args[1] == "span" {
		main()
		return
	}
	os.Exit(m.Run())
}

// fakeGitHub is one scale set with its runners. It counts a job as running until the test ends it.
type fakeGitHub struct {
	listener.Client
	set        *scaleset.RunnerScaleSet
	runners    map[string]int
	busy       map[string]bool
	minted     int
	registered []string
	mintErr    error
	acquireErr error
	refused    map[int64]bool // Offers it answers with an error.
	taken      map[int64]bool
	loseReply  bool // The next take succeeds without an answer.
	removeErr  error
}

func newFakeGitHub(p pool) *fakeGitHub {
	return &fakeGitHub{set: testSet(p), runners: map[string]int{}, busy: map[string]bool{},
		refused: map[int64]bool{}, taken: map[int64]bool{}}
}

func (f *fakeGitHub) GetRunnerScaleSetByID(context.Context, int) (*scaleset.RunnerScaleSet, error) {
	return f.set, nil
}

func (f *fakeGitHub) AcquireJobs(_ context.Context, ids []int64) ([]int64, error) {
	if f.acquireErr != nil {
		return nil, f.acquireErr
	}
	if slices.ContainsFunc(ids, func(id int64) bool { return f.refused[id] }) {
		return nil, errors.New("HTTP 404")
	}
	for _, id := range ids {
		if !f.taken[id] {
			f.taken[id] = true
			f.set.Statistics.TotalAssignedJobs++
		}
	}
	if f.loseReply {
		f.loseReply = false
		return nil, errors.New("connection reset")
	}
	return ids, nil
}

func (f *fakeGitHub) GenerateJitRunnerConfig(_ context.Context, s *scaleset.RunnerScaleSetJitRunnerSetting, id int) (*scaleset.RunnerScaleSetJitRunnerConfig, error) {
	f.minted++
	if f.mintErr != nil {
		return nil, f.mintErr
	}
	f.runners[s.Name] = f.minted
	f.registered = append(f.registered, s.Name)
	return &scaleset.RunnerScaleSetJitRunnerConfig{EncodedJITConfig: encodeEnvelope(jitFiles()),
		Runner: &scaleset.RunnerReference{ID: f.minted, Name: s.Name, RunnerScaleSetID: id}}, nil
}

func (f *fakeGitHub) GetRunnerByName(_ context.Context, name string) (*scaleset.RunnerReference, error) {
	if id := f.runners[name]; id > 0 {
		return &scaleset.RunnerReference{ID: id, Name: name, RunnerScaleSetID: f.set.ID}, nil
	}
	return nil, nil
}

func (f *fakeGitHub) RemoveRunner(_ context.Context, id int64) error {
	for name, known := range f.runners {
		if int64(known) == id {
			if f.removeErr != nil {
				return f.removeErr
			}
			if f.busy[name] {
				return fmt.Errorf("delete runner: %w", scaleset.JobStillRunningError)
			}
			delete(f.runners, name)
		}
	}
	return nil
}

// take marks a runner's job as started.
func (f *fakeGitHub) take(name string) {
	f.busy[name] = true
	f.set.Statistics.TotalRunningJobs++
}

// finish ends one job, as GitHub does when its runner reports or has been silent for too long.
func (f *fakeGitHub) finish(name string) {
	delete(f.busy, name)
	f.set.Statistics.TotalRunningJobs--
	f.set.Statistics.TotalAssignedJobs--
}

type fakeSpans struct {
	now     func() time.Time
	held    []heldSpan
	started []StartRequest
	drained []string
	mute    error
}

func (f *fakeSpans) list() ([]heldSpan, error) { return slices.Clone(f.held), nil }

func (f *fakeSpans) open(g generation) error {
	f.held = append(f.held, heldSpan{generation: g, name: fmt.Sprintf("span-%d", len(f.held)+1)})
	return nil
}

func (f *fakeSpans) span(name string) *heldSpan {
	return &f.held[slices.IndexFunc(f.held, func(s heldSpan) bool { return s.name == name })]
}

func (f *fakeSpans) end(name string) {
	f.held = slices.DeleteFunc(f.held, func(s heldSpan) bool { return s.name == name })
}

// measure makes a Span ready, with the same idle CPU and memory on each of its members.
func (f *fakeSpans) measure(name string, idle float64, availableMiB int) {
	s := f.span(name)
	if s.status == nil {
		s.status = &SpanStatus{Ready: true, Jobs: map[string]SpanJob{}}
	}
	s.status.Loads = map[string]MemberLoad{}
	for _, member := range s.Members {
		s.status.Loads[member] = MemberLoad{Name: member, CPUs: max(20, int(idle)), Idle: idle, MemoryMiB: 65536, AvailableMiB: availableMiB, At: f.now()}
	}
}

func (f *fakeSpans) start(name string, r StartRequest) error {
	if f.mute != nil {
		return f.mute
	}
	f.started = append(f.started, r)
	f.span(name).status.Jobs[r.ID] = SpanJob{Member: r.Member, Started: f.now()}
	return nil
}

func (f *fakeSpans) forget(name, id string) error {
	delete(f.span(name).status.Jobs, id)
	return nil
}

func (f *fakeSpans) drain(name string) error {
	f.drained = append(f.drained, name)
	f.span(name).status.Draining = true
	return nil
}

type liveFixture struct {
	*dispatcher
	t       *testing.T
	github  *fakeGitHub
	fake    *fakeSpans
	clock   time.Time
	offered int
	members []string
	host    hostLoad          // What every machine reports about itself.
	free    map[string]int    // Memory for another guest on the machines that report it.
	builds  map[string]string // The Fabric version each machine reports, if any.
}

func newLiveFixture(t *testing.T) *liveFixture {
	p := testPool()
	f := &liveFixture{t: t, github: newFakeGitHub(p), clock: time.Unix(1_800_000_000, 0), members: []string{"one", "two"},
		host: hostLoad{State: "ready", Backends: []string{"native-vm"}}}
	f.fake = &fakeSpans{now: func() time.Time { return f.clock }}
	f.restart(spanConfig{SetID: p.setID, Image: "first", Members: f.members}, t.TempDir())
	return f
}

// restart replaces the dispatcher with a new one that knows only what was saved.
func (f *liveFixture) restart(c spanConfig, dir string) {
	d, err := newDispatcher(testPool(), c, dir, func() {})
	if err != nil {
		f.t.Fatal(err)
	}
	d.spans, d.now = f.fake, func() time.Time { return f.clock }
	d.hosts = func() hostSnapshot {
		machines := map[string]hostLoad{"": f.host}
		for _, name := range f.members {
			host := f.host
			if free, known := f.free[name]; known {
				host.FreeMemoryMiB = &free
			}
			machines[name] = host
		}
		for name, build := range f.builds {
			if host, reachable := machines[name]; reachable {
				host.Version = build
				machines[name] = host
			}
		}
		return hostSnapshot{f.clock, machines}
	}
	d.client, d.session, d.max = f.github, f.github, func(n int) { f.offered = n }
	f.dispatcher = d
}

// pass moves the clock while every member keeps reporting its load.
func (f *liveFixture) pass(after time.Duration) {
	f.clock = f.clock.Add(after)
	for _, s := range f.fake.held {
		if s.status != nil {
			for name, load := range s.status.Loads {
				load.At = f.clock
				s.status.Loads[name] = load
			}
		}
	}
}

func (f *liveFixture) step(after time.Duration, msg *scaleset.RunnerScaleSetMessage) {
	f.t.Helper()
	f.pass(after)
	if err := f.Scale(f.t.Context(), msg); err != nil {
		f.t.Fatal(err)
	}
}

func (f *liveFixture) up() bool { return signalAt([]*dispatcher{f.dispatcher}, f.clock, false).Up }

// opened returns a fixture whose first Span is ready with the given idle CPU and memory on each member.
func opened(t *testing.T, idle float64, availableMiB int) *liveFixture {
	f := newLiveFixture(t)
	f.step(0, nil)
	if len(f.fake.held) != 1 || f.up() || f.offered != 0 {
		t.Fatalf("before the Span is ready: %d Spans, up %t, offered %d", len(f.fake.held), f.up(), f.offered)
	}
	f.fake.measure("span-1", idle, availableMiB)
	f.step(liveTick, nil)
	if want := 2 * min(int(idle)/runnerCPUs, (availableMiB-reserveMemoryMiB)/runnerMemoryMiB); !f.up() || f.offered != want {
		t.Fatalf("with a ready Span: up %t, offered %d, want %d", f.up(), f.offered, want)
	}
	return f
}

func TestMeasuredRoomDecidesHowManyRunnersStart(t *testing.T) {
	f := opened(t, 40, 60000)
	f.step(liveTick, jobAvailable(slices.Collect(maps.Keys(map[int64]bool{1: true, 2: true, 3: true, 4: true, 5: true, 6: true, 7: true, 8: true, 9: true, 10: true, 11: true, 12: true}))...))
	for _, member := range f.members {
		if n := len(slices.DeleteFunc(slices.Clone(f.fake.started), func(r StartRequest) bool { return r.Member != member })); n != 5 {
			t.Fatalf("%d runners on %s, want 5", n, member)
		}
	}
	// Two members with 40 idle CPUs hold five new runners each until those show what they use.
	if len(f.fake.started) != 10 || f.github.set.Statistics.TotalAssignedJobs != 10 || f.offered != 10 {
		t.Fatalf("started %d runners, took %d jobs and offered %d, want 10 each", len(f.fake.started), f.github.set.Statistics.TotalAssignedJobs, f.offered)
	}
	f.step(liveTick, nil)
	if len(f.fake.started) != 10 {
		t.Fatalf("started %d runners before the first ones settled", len(f.fake.started))
	}
	for _, r := range f.fake.started {
		f.github.take(r.ID)
	}
	f.fake.measure("span-1", 7.9, 60000)
	f.step(2*settleTime, nil)
	f.fake.measure("span-1", 40, reserveMemoryMiB+runnerMemoryMiB-1)
	f.step(liveTick, nil)
	if len(f.fake.started) != 10 {
		t.Fatalf("started %d runners without room", len(f.fake.started))
	}
	f.fake.measure("span-1", 40, 60000)
	f.step(liveTick, nil)
	if len(f.fake.started) != 10 {
		t.Fatalf("started %d runners while idle ones still had a claim to every core", len(f.fake.started))
	}
	for _, r := range f.fake.started[:2] {
		f.fake.span("span-1").status.Jobs[r.ID] = SpanJob{Member: r.Member, Done: true}
	}
	f.step(liveTick, nil)
	f.step(liveTick, nil)
	if len(f.fake.started) != 12 {
		t.Fatalf("started %d runners after two ended, want every job running", len(f.fake.started))
	}
}

func TestARunnerThatEndsIsForgottenAndUnregistered(t *testing.T) {
	f := opened(t, 20, 60000)
	f.step(liveTick, jobAvailable(1))
	name := f.fake.started[0].ID
	f.github.take(name)
	jobs := f.fake.span("span-1").status.Jobs
	job := jobs[name]
	job.Done = true
	jobs[name] = job
	f.github.finish(name)
	f.step(liveTick, nil)
	left, err := f.runners(f.fake.held)
	if err != nil || len(left) != 0 || len(jobs) != 0 || len(f.github.runners) != 0 || len(f.fake.started) != 1 {
		t.Fatalf("left state %v, jobs %v, registrations %v, %d starts, error %v", left, jobs, f.github.runners, len(f.fake.started), err)
	}
}

func TestALostRunnerIsNeverReplacedWhileGitHubCountsItsJob(t *testing.T) {
	f := opened(t, 20, 60000)
	f.step(liveTick, jobAvailable(1))
	name := f.fake.started[0].ID
	f.github.take(name)
	f.step(provenAfter, nil)
	jobs := f.fake.span("span-1").status.Jobs
	jobs[name] = SpanJob{Member: jobs[name].Member, Done: true, Lost: true}
	f.step(liveTick, nil)
	f.step(2*heartbeat, nil)
	if f.github.runners[name] == 0 || len(f.fake.started) != 1 {
		t.Fatalf("a job GitHub still runs: registrations %v, %d starts", f.github.runners, len(f.fake.started))
	}
	// Another job does get a runner meanwhile, and only one.
	f.step(liveTick, jobAvailable(2))
	f.step(liveTick, nil)
	f.step(2*heartbeat, nil)
	if len(f.fake.started) != 2 {
		t.Fatalf("%d starts for one new job beside a lost one", len(f.fake.started))
	}
	// Without an answer about the lost runner, GitHub's count of running jobs still keeps its job from a second one.
	f.github.removeErr = errors.New("HTTP 500")
	f.step(2*heartbeat, nil)
	f.step(2*heartbeat, nil)
	f.github.removeErr = nil
	if len(f.fake.started) != 2 {
		t.Fatalf("%d starts while GitHub does not answer about the lost runner", len(f.fake.started))
	}
	f.github.finish(name)
	f.step(2*heartbeat, nil)
	if f.github.runners[name] != 0 || len(f.fake.started) != 2 {
		t.Fatalf("after GitHub ended the job: registrations %v, %d starts", f.github.runners, len(f.fake.started))
	}
}

func TestALostRunnersJobIsHeldBetweenRemovalRetries(t *testing.T) {
	f := opened(t, 20, 60000)
	f.step(liveTick, jobAvailable(1))
	// The runner took its job, but GitHub's count of running jobs does not show that yet.
	name := f.fake.started[0].ID
	f.github.busy[name] = true
	f.step(provenAfter, nil)
	jobs := f.fake.span("span-1").status.Jobs
	jobs[name] = SpanJob{Member: jobs[name].Member, Done: true, Lost: true}
	for range 2 * int(retryAfter/liveTick) {
		f.step(liveTick, &scaleset.RunnerScaleSetMessage{})
		if len(f.fake.started) != 1 {
			t.Fatal("started a second runner for a job that a lost runner may still have")
		}
	}
}

func TestAJobRunningOnAnUnknownRunnerGetsNoOther(t *testing.T) {
	f := opened(t, 20, 60000)
	f.github.set.Statistics.TotalAssignedJobs, f.github.set.Statistics.TotalRunningJobs = 1, 1
	f.step(2*heartbeat, nil)
	if len(f.fake.started) != 0 {
		t.Fatal("started a runner for a job that already runs, though its runner's state is gone")
	}
}

func TestALostSpanReopensAndTurnsTheSignalOff(t *testing.T) {
	f := opened(t, 20, 60000)
	f.step(liveTick, jobAvailable(1))
	f.fake.end("span-1")
	f.step(liveTick, nil)
	if f.up() || f.offered != 0 {
		t.Fatalf("without a Span: up %t, offered %d", f.up(), f.offered)
	}
	f.step(reopenAfter, nil)
	if len(f.fake.held) != 1 {
		t.Fatalf("%d Spans opened after the loss", len(f.fake.held))
	}
	// The runner had not taken its job, so the job gets another runner in the new Span.
	f.fake.measure("span-1", 20, 60000)
	f.step(liveTick, nil)
	if !f.up() || len(f.fake.started) != 2 || len(f.github.runners) != 1 {
		t.Fatalf("after reopening: up %t, %d starts, registrations %v", f.up(), len(f.fake.started), f.github.runners)
	}
}

func TestALossSoonAfterAHandOverReopensAtOnce(t *testing.T) {
	f := opened(t, 20, 60000)
	c := f.next.Config
	c.Image = "second"
	f.restart(c, f.dir)
	f.step(reopenAfter, nil)
	f.fake.measure("span-2", 20, 60000)
	f.step(liveTick, nil)
	f.fake.held = nil
	f.step(liveTick, nil)
	f.step(liveTick, nil)
	if len(f.fake.held) != 1 {
		t.Fatalf("%d Spans opened after the loss", len(f.fake.held))
	}
}

func TestASpanThatKeepsFailingIsRetriedMoreSlowly(t *testing.T) {
	f := newLiveFixture(t)
	opens := 0
	for range 360 {
		if len(f.fake.held) > 0 {
			opens++
			f.fake.held = nil
		}
		f.step(liveTick, nil)
	}
	if opens < 4 || opens > 8 {
		t.Fatalf("%d attempts in half an hour", opens)
	}
}

func TestARestartNeitherLosesNorDoublesARunner(t *testing.T) {
	f := opened(t, 20, 60000)
	f.step(liveTick, jobAvailable(1, 2))
	f.github.take(f.fake.started[0].ID)
	f.restart(f.next.Config, f.dir)
	f.step(liveTick, &scaleset.RunnerScaleSetMessage{MessageID: listener.InitialMessageID, Statistics: f.github.set.Statistics})
	if len(f.fake.started) != 2 || len(f.fake.held) != 1 || len(f.github.runners) != 2 {
		t.Fatalf("after a restart: %d starts, %d Spans, registrations %v", len(f.fake.started), len(f.fake.held), f.github.runners)
	}
	// One runner was registered and never sent, one was sent and never arrived. Both make room for a real one.
	for i, phase := range []string{"mint", "dispatch"} {
		r := liveRunner{marker: newRunner(f.pool, f.clock), Span: "span-1"}
		r.Phase, r.RunnerID = phase, 90+i
		f.github.runners[r.Name] = 90 + i
		if err := writePrivate(f.path(r.Name), r); err != nil {
			t.Fatal(err)
		}
	}
	f.restart(f.next.Config, f.dir)
	f.step(liveTick, nil)
	if len(f.github.runners) != 2 || len(f.fake.started) != 2 {
		t.Fatalf("after an interrupted start: registrations %v, %d starts", f.github.runners, len(f.fake.started))
	}
}

func TestAnUnansweredStartIsNotRepeatedWhileTheSpanMayHaveIt(t *testing.T) {
	f := opened(t, 20, 60000)
	f.fake.mute = errors.New("timeout")
	f.step(liveTick, jobAvailable(1))
	name := f.github.registered[0]
	// The start arrived after all, and then the holder stops answering.
	s := f.fake.span("span-1")
	s.status.Jobs[name] = SpanJob{Member: "one", Started: f.clock}
	f.step(liveTick, nil)
	status := s.status
	s.status = nil
	f.step(liveTick, nil)
	s.status = status
	f.step(liveTick, nil)
	if f.github.minted != 1 {
		t.Fatalf("minted %d runners for one job", f.github.minted)
	}
}

func TestHandOver(t *testing.T) {
	for _, reason := range []string{"configuration", "age", "returned member"} {
		t.Run(reason, func(t *testing.T) {
			f := newLiveFixture(t)
			if reason == "returned member" {
				f.members = []string{"one"}
			}
			f.step(0, nil)
			f.fake.measure("span-1", 20, 60000)
			f.step(liveTick, jobAvailable(1))
			f.step(rejoinAfter, nil)
			if len(f.fake.held) != 1 {
				t.Fatal("replaced a Span without a reason")
			}
			switch reason {
			case "configuration":
				c := f.next.Config
				c.Image = "second"
				f.restart(c, f.dir)
				f.step(liveTick, nil)
			case "age":
				f.step(replaceAfter-rejoinAfter, nil)
			case "returned member":
				f.members = []string{"one", "two"}
				f.step(heartbeat, nil)
			}
			if len(f.fake.held) != 2 || len(f.fake.drained) != 0 || !f.up() {
				t.Fatalf("while the next Span boots: %d Spans, drained %v, up %t", len(f.fake.held), f.fake.drained, f.up())
			}
			f.step(liveTick, jobAvailable(2))
			f.fake.measure("span-2", 20, 60000)
			f.step(2*settleTime, jobAvailable(3))
			f.step(liveTick, nil)
			if !slices.Equal(f.fake.drained, []string{"span-1"}) || len(f.fake.span("span-1").status.Jobs) != 2 || len(f.fake.span("span-2").status.Jobs) != 1 {
				t.Fatalf("after the hand-over: drained %v, Spans %+v", f.fake.drained, f.fake.held)
			}
			f.fake.end("span-1")
			f.step(liveTick, nil)
			if len(f.fake.held) != 1 || !f.up() {
				t.Fatalf("after the old Span ended: %d Spans, up %t", len(f.fake.held), f.up())
			}
		})
	}
}

func TestASpanOpensOnTheMachinesWithRoom(t *testing.T) {
	f := newLiveFixture(t)
	c := f.next.Config
	c.MemoryMiB = 32768
	f.restart(c, f.dir)
	f.free = map[string]int{"one": 32767, "two": 32768}
	f.step(0, nil)
	if got := f.fake.held[0].Members; !slices.Equal(got, []string{"two"}) {
		t.Fatalf("opened on %v", got)
	}
	f.fake.measure("span-1", 20, 60000)
	f.step(liveTick, nil)
	// Moving to another single machine gains nothing.
	f.free = map[string]int{"one": 40000, "two": 0}
	f.step(rejoinAfter, nil)
	if len(f.fake.held) != 1 || !f.up() {
		t.Fatalf("%d Spans, up %t", len(f.fake.held), f.up())
	}
	f.free["two"] = 40000
	f.step(heartbeat, nil)
	if len(f.fake.held) != 2 || !slices.Equal(f.fake.held[1].Members, []string{"one", "two"}) {
		t.Fatalf("with room on both: %+v", f.fake.held)
	}
}

func TestAnOldSpanMakesRoomForANewRecipe(t *testing.T) {
	f := opened(t, 20, 60000)
	c := f.next.Config
	c.Image = "second"
	f.restart(c, f.dir)
	f.step(reopenAfter, nil)
	if len(f.fake.held) != 2 {
		t.Fatalf("%d Spans after the recipe changed", len(f.fake.held))
	}
	// The new Span finds no room, and a restarted dispatcher still knows since when.
	f.step(yieldAfter-liveTick, nil)
	if len(f.fake.drained) != 0 {
		t.Fatalf("drained %v too early", f.fake.drained)
	}
	f.restart(c, f.dir)
	f.step(liveTick, jobAvailable(1))
	if !slices.Equal(f.fake.drained, []string{"span-1"}) || len(f.fake.started) != 0 {
		t.Fatalf("drained %v, started %v", f.fake.drained, f.fake.started)
	}
	f.fake.end("span-1")
	f.fake.measure("span-2", 20, 60000)
	f.step(liveTick, nil)
	if !f.up() || len(f.fake.started) != 1 {
		t.Fatalf("after the hand-over: up %t, started %v", f.up(), f.fake.started)
	}
}

func TestAnOldSpanYieldsWhenItsReplacementCannotEvenOpen(t *testing.T) {
	f := opened(t, 20, 60000)
	c := f.next.Config
	c.Image, c.MemoryMiB = "second", 32768
	f.free = map[string]int{"one": 0, "two": 0}
	f.restart(c, f.dir)
	f.step(reopenAfter, nil)
	f.step(yieldAfter-liveTick, nil)
	if len(f.fake.held) != 1 || len(f.fake.drained) != 0 {
		t.Fatalf("%d Spans, drained %v too early", len(f.fake.held), f.fake.drained)
	}
	f.step(liveTick, jobAvailable(1))
	if !slices.Equal(f.fake.drained, []string{"span-1"}) || len(f.fake.started) != 0 {
		t.Fatalf("drained %v, started %v", f.fake.drained, f.fake.started)
	}
	f.fake.end("span-1")
	f.free = map[string]int{"one": 40000, "two": 40000}
	f.step(liveTick, nil)
	f.fake.measure("span-1", 20, 60000)
	f.step(liveTick, nil)
	if !f.up() || len(f.fake.started) != 1 {
		t.Fatalf("up %t, started %v", f.up(), f.fake.started)
	}
}

func TestAFabricUpdateOpensOneNewSpan(t *testing.T) {
	origin := "" // The fixture's Span has an unnamed origin.
	for _, updated := range [][]string{{"one"}, {origin}, {"one", "two", origin}} {
		t.Run(strings.Join(updated, ","), func(t *testing.T) {
			f := newLiveFixture(t)
			f.builds = map[string]string{origin: "old", "one": "old", "two": "old"}
			f.step(0, nil)
			f.fake.measure("span-1", 20, 60000)
			f.step(liveTick, jobAvailable(1))
			f.step(2*updateSettles, nil)
			f.step(liveTick, nil)
			for _, name := range updated {
				// The machine does not answer for a moment, which is no update.
				delete(f.builds, name)
				f.step(updateSettles/2, nil)
				f.builds[name] = "new"
				f.step(updateSettles/2, nil)
				f.step(updateSettles/4, nil)
				if len(f.fake.held) != 1 {
					t.Fatalf("opened a Span while the machines were still updating, after %q", name)
				}
			}
			// A restarted dispatcher still knows which builds the Span started on.
			f.restart(f.next.Config, f.dir)
			f.step(liveTick, nil)
			f.step(updateSettles, nil)
			if len(f.fake.held) != 2 || len(f.fake.drained) != 0 || !f.up() {
				t.Fatalf("after the update: %d Spans, drained %v, up %t", len(f.fake.held), f.fake.drained, f.up())
			}
			f.fake.measure("span-2", 20, 60000)
			f.step(liveTick, jobAvailable(2))
			f.step(2*updateSettles, nil)
			f.step(liveTick, nil)
			if len(f.fake.held) != 2 || !slices.Equal(f.fake.drained, []string{"span-1"}) ||
				len(f.fake.span("span-1").status.Jobs) != 1 || len(f.fake.span("span-2").status.Jobs) != 1 {
				t.Fatalf("after the hand-over: drained %v, Spans %+v", f.fake.drained, f.fake.held)
			}
		})
	}
}

func TestAnUpdatedSpanYieldsWhenItsReplacementCannotOpen(t *testing.T) {
	f := newLiveFixture(t)
	f.builds = map[string]string{"one": "old", "two": "old"}
	c := f.next.Config
	c.MemoryMiB = 32768
	f.restart(c, f.dir)
	f.step(0, nil)
	f.fake.measure("span-1", 20, 60000)
	f.step(liveTick, nil)
	f.free = map[string]int{"one": 0, "two": 0}
	f.builds["one"] = "new"
	f.step(liveTick, nil)
	f.step(updateSettles, nil)
	f.step(yieldAfter-liveTick, nil)
	if len(f.fake.held) != 1 || len(f.fake.drained) != 0 {
		t.Fatalf("%d Spans, drained %v too early", len(f.fake.held), f.fake.drained)
	}
	f.step(liveTick, nil)
	if !slices.Equal(f.fake.drained, []string{"span-1"}) {
		t.Fatalf("drained %v", f.fake.drained)
	}
}

func TestASpanTakesNoJobItsProvidersMightEnd(t *testing.T) {
	f := opened(t, 20, 60000)
	f.step(replaceAfter, nil)
	if len(f.fake.held) != 2 {
		t.Fatalf("%d Spans when the first is due for replacement", len(f.fake.held))
	}
	// The next Span never finds room beside the first.
	f.fake.end("span-2")
	f.step(stopAfter-replaceAfter, jobAvailable(1))
	if f.up() || len(f.fake.started) != 0 || !slices.Equal(f.fake.drained, []string{"span-1"}) {
		t.Fatalf("near the providers' limit: up %t, %d starts, drained %v", f.up(), len(f.fake.started), f.fake.drained)
	}
}

func TestAMemberThatWaitsForItsDiskTakesNoRunner(t *testing.T) {
	f := opened(t, 40, 60000)
	slow := func(waiting float64) {
		for name, load := range f.fake.span("span-1").status.Loads {
			load.Waiting, load.At = waiting, f.now()
			f.fake.span("span-1").status.Loads[name] = load
		}
	}
	slow(6)
	f.step(0, jobAvailable(1, 2))
	if len(f.fake.started) != 0 {
		t.Fatalf("started %d runners on members with 6 of 40 CPUs waiting for the disk", len(f.fake.started))
	}
	slow(5)
	f.step(0, nil)
	if len(f.fake.started) != 2 {
		t.Fatalf("started %d runners once the disk kept up, want 2", len(f.fake.started))
	}
}

func TestAShortJobGivesItsCoresBack(t *testing.T) {
	f := opened(t, 20, 60000)
	f.step(liveTick, jobAvailable(1, 2, 3, 4, 5, 6))
	if len(f.fake.started) != 4 {
		t.Fatalf("started %d runners on two members of 20 cores, want 4", len(f.fake.started))
	}
	started := func(runner, name string) *scaleset.RunnerScaleSetMessage {
		return &scaleset.RunnerScaleSetMessage{JobStartedMessages: []*scaleset.JobStarted{{RunnerName: runner,
			JobMessageBase: scaleset.JobMessageBase{RunnerRequestID: 100, JobDisplayName: name}}}}
	}
	f.step(liveTick, started(f.fake.started[0].ID, "smoke (arm)"))
	if len(f.fake.started) != 4 {
		t.Fatalf("started %d runners beside four long jobs", len(f.fake.started))
	}
	f.step(liveTick, started(f.fake.started[1].ID, "image (arm64, fabric-live-arm64)"))
	if len(f.fake.started) != 5 {
		t.Fatalf("started %d runners once one job turned out to be short, want 5", len(f.fake.started))
	}
}

func TestAnOldSpanStillUsesTheMachinesItShares(t *testing.T) {
	f := opened(t, 8, 60000)
	c := f.next.Config
	c.Image = "second"
	f.restart(c, f.dir)
	f.step(reopenAfter, nil)
	f.fake.measure("span-2", 20, 60000)
	f.step(liveTick, jobAvailable(1, 2, 3, 4))
	// The old guest keeps 12 of each machine's 20 CPUs busy, which leaves one runner's worth on each.
	if len(f.fake.started) != 2 {
		t.Fatalf("started %d runners beside a busy old Span, want 2", len(f.fake.started))
	}
}

func TestAFailedRunnerHoldsItsMember(t *testing.T) {
	f := opened(t, 20, 60000)
	f.step(liveTick, jobAvailable(1))
	first := f.fake.started[0]
	f.fake.span("span-1").status.Jobs[first.ID] = SpanJob{Member: first.Member, Done: true, Code: 125}
	f.step(liveTick, nil)
	if len(f.fake.started) != 2 || f.fake.started[1].Member == first.Member {
		t.Fatalf("a launcher that failed on %s led to starts %+v", first.Member, f.fake.started)
	}
}

// endEvery makes each runner that a Span has end at once with the given status.
func (f *liveFixture) endEvery(code int) {
	for _, s := range f.fake.held {
		for id, job := range s.status.Jobs {
			job.Done, job.Code = true, code
			s.status.Jobs[id] = job
		}
	}
}

// watch steps for a time and returns how long the signal was up and how often it changed.
func (f *liveFixture) watch(span time.Duration, between func()) (up time.Duration, changes int) {
	f.t.Helper()
	last := f.up()
	for range int(span / liveTick) {
		f.step(liveTick, nil)
		if f.up() {
			up += liveTick
		}
		if f.up() != last {
			last, changes = f.up(), changes+1
		}
		between()
	}
	return up, changes
}

func TestTheSignalGoesDownWhileNothingStarts(t *testing.T) {
	broken := errors.New("HTTP 500")
	for _, tc := range []struct {
		name   string
		mints  int // The most registrations one waiting job may cost in an hour.
		cause  func(*liveFixture)
		during func(*liveFixture)
	}{
		{"no memory", 0, func(f *liveFixture) { f.fake.measure("span-1", 20, 8000) }, func(*liveFixture) {}},
		{"a launcher that exits 127", 16, func(*liveFixture) {}, func(f *liveFixture) { f.endEvery(127) }},
		{"GitHub refuses registrations", 9, func(f *liveFixture) { f.github.mintErr = broken }, func(*liveFixture) {}},
		{"the Span takes no starts", 16, func(f *liveFixture) { f.fake.mute = broken }, func(*liveFixture) {}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := opened(t, 20, 60000)
			tc.cause(f)
			f.step(liveTick, jobAvailable(1))
			up, changes := f.watch(time.Hour, func() { tc.during(f) })
			if up > patience+liveTick || changes != 1 || f.up() || f.github.minted > tc.mints {
				t.Fatalf("up for %s with %d changes and %d registrations for one job", up, changes, f.github.minted)
			}
			// Once the cause is gone the waiting job starts, and that brings the signal back.
			f.fake.measure("span-1", 20, 60000)
			f.github.mintErr, f.fake.mute = nil, nil
			f.watch(longestRetry+time.Minute, func() {})
			if !f.up() {
				t.Fatal("still down after the job started")
			}
		})
	}
}

func TestTheSignalRecoversWithoutAJobToTryWith(t *testing.T) {
	f := opened(t, 20, 60000)
	f.step(liveTick, jobAvailable(1))
	f.watch(30*time.Minute, func() { f.endEvery(127) })
	f.github.set.Statistics.TotalAssignedJobs = 0
	f.watch(longestRetry+2*heartbeat, func() {})
	if !f.up() {
		t.Fatal("down for good after the waiting job was cancelled")
	}
}

func TestAnOfferOutlivesTheMessageThatBroughtIt(t *testing.T) {
	f := newLiveFixture(t)
	f.step(0, jobAvailable(1, 2, 3))
	f.step(liveTick, &scaleset.RunnerScaleSetMessage{JobCompletedMessages: []*scaleset.JobCompleted{{JobMessageBase: scaleset.JobMessageBase{RunnerRequestID: 2}}}})
	f.restart(f.next.Config, f.dir)
	f.fake.measure("span-1", 20, 60000)
	// GitHub may refuse one of them for good.
	f.github.acquireErr = errors.New("HTTP 404")
	f.step(liveTick, nil)
	if len(f.fake.started) != 0 || len(f.offers) != 2 {
		t.Fatalf("%d starts and offers %v while GitHub refuses", len(f.fake.started), f.offers)
	}
	f.github.acquireErr = nil
	f.watch(5*time.Minute, func() {})
	if len(f.fake.started) != 2 || len(f.offers) != 0 {
		t.Fatalf("%d starts, offers left %v", len(f.fake.started), f.offers)
	}
	f.github.set.Statistics.TotalAssignedJobs = 0
	f.fake.measure("span-1", 0, 60000)
	f.step(liveTick, jobAvailable(4))
	f.step(offerLifetime, nil)
	f.step(liveTick, jobAvailable())
	if len(f.offers) != 0 {
		t.Fatalf("kept a void offer %v", f.offers)
	}
}

func TestABadOfferHoldsUpNoOtherJob(t *testing.T) {
	f := opened(t, 40, 60000)
	for _, bad := range []int64{1, 2, 3} {
		f.github.refused[bad] = true
	}
	f.step(liveTick, jobAvailable(1, 4, 2, 5, 3))
	// Every offer gets its own request once the shared one has failed, and each bad one costs at most one tick.
	for range 5 {
		f.step(liveTick, nil)
	}
	if !f.github.taken[4] || !f.github.taken[5] || len(f.fake.started) != 2 || len(f.offers) != 3 {
		t.Fatalf("took %v with %d starts, offers left %v", f.github.taken, len(f.fake.started), f.offers)
	}
	// A later job starts at once, whatever pause the bad ones are in.
	for id := int64(6); id < 10; id++ {
		f.step(longestRetry/2, jobAvailable(id))
		if !f.github.taken[id] {
			t.Fatalf("job %d waits behind bad offers", id)
		}
		f.github.set.Statistics.TotalAssignedJobs = 0
		f.fake.span("span-1").status.Jobs = map[string]SpanJob{}
		f.step(liveTick, nil)
	}
	// Bad offers alone are no waiting jobs, so the signal stays up, and they are still asked for now and then.
	if up, changes := f.watch(time.Hour, func() {}); changes != 0 || up < time.Hour {
		t.Fatalf("up for %s with %d changes beside bad offers", up, changes)
	}
	clear(f.github.refused)
	f.watch(longestRetry+heartbeat, func() {})
	if len(f.offers) != 0 {
		t.Fatalf("never asked again for %v", f.offers)
	}
}

func TestATakeWithoutAnAnswerStartsOneRunner(t *testing.T) {
	for _, tc := range []struct {
		jobs    []int64
		restart bool
	}{{[]int64{1}, false}, {[]int64{1, 2}, false}, {[]int64{1, 2}, true}} {
		f, jobs := opened(t, 20, 60000), tc.jobs
		f.github.loseReply = true
		f.step(liveTick, jobAvailable(jobs...))
		if len(f.offers) != len(jobs) || len(f.fake.started) != 0 {
			t.Fatalf("after a lost reply: offers %v, %d starts", f.offers, len(f.fake.started))
		}
		if tc.restart {
			f.restart(f.next.Config, f.dir)
		}
		f.watch(5*time.Minute, func() {})
		if len(f.offers) != 0 || len(f.fake.started) != len(jobs) {
			t.Fatalf("%d starts for %d jobs, offers left %v", len(f.fake.started), len(jobs), f.offers)
		}
	}
}

func TestARepeatedOfferIsTakenOnce(t *testing.T) {
	f := newLiveFixture(t)
	f.step(0, jobAvailable(1, 2))
	f.step(liveTick, jobAvailable(2, 1))
	if len(f.offers) != 2 {
		t.Fatalf("two jobs offered twice are kept as %v", f.offers)
	}
}

func TestFullMachinesTurnNewRunsAway(t *testing.T) {
	f := opened(t, 20, 60000)
	f.fake.measure("span-1", 0, 60000)
	if up, changes := f.watch(10*time.Minute, func() {}); up > patience || changes != 1 {
		t.Fatalf("up for %s with %d changes while no member had room", up, changes)
	}
	f.fake.measure("span-1", 20, 60000)
	f.step(liveTick, nil)
	if !f.up() {
		t.Fatal("down although the machines have room again")
	}
}

func TestAShortGitHubFailureLeavesTheSignalAlone(t *testing.T) {
	f := opened(t, 20, 60000)
	statistics := f.github.set.Statistics
	f.github.set.Statistics = nil
	f.pass(heartbeat)
	if err := f.Scale(t.Context(), nil); err == nil || !f.up() {
		t.Fatalf("after one failed read: error %v, up %t", err, f.up())
	}
	f.pass(2 * heartbeat)
	if f.up() {
		t.Fatal("up without GitHub")
	}
	f.github.set.Statistics = statistics
	f.step(liveTick, nil)
	if !f.up() {
		t.Fatal("down after GitHub came back")
	}
}

func TestOtherWorkOnAHostTakesRoom(t *testing.T) {
	number := func(n int) *int { return &n }
	for _, tc := range []struct {
		name string
		host hostLoad
		want int
	}{
		{"idle", hostLoad{Cores: 40, HostCPUPercent: number(0), HostAvailableMiB: number(100000)}, 10},
		{"busy", hostLoad{Cores: 40, HostCPUPercent: number(75)}, 2},
		{"full", hostLoad{Cores: 40, HostCPUPercent: number(95)}, 0},
		{"short of memory", hostLoad{HostAvailableMiB: number(reserveMemoryMiB + 2*runnerMemoryMiB)}, 4},
		{"under pressure or paused", hostLoad{Backends: []string{}}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := opened(t, 40, 60000)
			tc.host.State = "ready"
			if tc.host.Backends == nil {
				tc.host.Backends = []string{"native-vm"}
			}
			f.host = tc.host
			f.step(liveTick, jobAvailable(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12))
			if len(f.fake.started) != tc.want {
				t.Fatalf("started %d runners, want %d", len(f.fake.started), tc.want)
			}
		})
	}
}

func TestABadRunnerFileStopsNothing(t *testing.T) {
	f := opened(t, 20, 60000)
	f.step(liveTick, jobAvailable(1))
	running := f.fake.started[0].ID
	f.github.take(running)
	ended := newRunner(f.pool, f.clock).Name
	f.github.runners[ended] = 99
	stray := filepath.Join(f.dir, f.pool.label+"-notes.json")
	for _, file := range []string{f.path(running), f.path(ended), stray} {
		if err := os.WriteFile(file, []byte(`{"Name":`), 0600); err != nil {
			t.Fatal(err)
		}
	}
	// While the Span does not answer it may still have either runner.
	s := f.fake.span("span-1")
	status := s.status
	s.status = nil
	f.step(liveTick, nil)
	if f.github.runners[ended] == 0 {
		t.Fatal("removed a runner that may still run")
	}
	s.status = status
	f.step(liveTick, jobAvailable(2))
	left, err := f.runners(f.fake.held)
	if err != nil || len(left) != 2 || len(f.fake.started) != 2 || f.github.runners[ended] != 0 || f.github.runners[running] == 0 {
		t.Fatalf("runners %+v, %d starts, registrations %v, error %v", left, len(f.fake.started), f.github.runners, err)
	}
	for _, file := range []string{f.path(running), f.path(ended), stray} {
		if data, err := os.ReadFile(file + ".bad"); err != nil || string(data) != `{"Name":` {
			t.Fatalf("%s was not kept: %q, %v", file, data, err)
		}
	}
}

func TestPrivateConfiguration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "live.json")
	span := spanConfig{Fabric: "/bin/fabric", Home: "/home", Image: "sha256:" + strings.Repeat("a", 64), Origin: "origin", Members: []string{"one"}, CPUs: 4, MemoryMiB: 8192}
	valid := liveConfig{Repository: "owner/repo", X64: &span}
	load := func(c liveConfig, provision bool) error {
		t.Helper()
		if err := writePrivate(path, c); err != nil {
			t.Fatal(err)
		}
		_, err := loadLiveConfig(path, provision)
		return err
	}
	if err := load(valid, true); err != nil {
		t.Fatalf("before provisioning: %v", err)
	}
	if load(valid, false) == nil {
		t.Fatal("ran without a scale set ID")
	}
	for _, change := range []func(*liveConfig, *spanConfig){
		func(c *liveConfig, _ *spanConfig) { c.Repository = "../repo" },
		func(c *liveConfig, _ *spanConfig) { c.Repository = "owner/.." },
		func(c *liveConfig, _ *spanConfig) { c.X64 = nil },
		func(_ *liveConfig, s *spanConfig) { s.Image = "latest" },
		func(_ *liveConfig, s *spanConfig) { s.SetID = -1 },
		func(_ *liveConfig, s *spanConfig) { s.Fabric = "fabric" },
		func(_ *liveConfig, s *spanConfig) { s.Members = []string{"origin"} },
	} {
		broken, changed := valid, span
		broken.X64 = &changed
		change(&broken, &changed)
		if load(broken, true) == nil {
			t.Fatalf("accepted %+v with %+v", broken, changed)
		}
	}
	if err := load(valid, true); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := loadLiveConfig(path, true); err == nil {
		t.Fatal("accepted a configuration others can read")
	}
}

func TestStrandedRunsAreThoseQueuedTooLongForThisPool(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	job := func(status, label, created string) string {
		return fmt.Sprintf(`{"status":%q,"labels":[%q],"created_at":%q}`, status, label, created)
	}
	old, fresh := "2027-01-15T07:00:00Z", "2027-01-15T07:59:00Z"
	script := `#!/bin/sh
case "$2" in
  *status=queued*) echo '{"workflow_runs":[{"id":1},{"id":2}]}';;
  *status=in_progress*) echo '{"workflow_runs":[{"id":3},{"id":4}]}';;
  */runs/1/*) echo '{"jobs":[` + job("queued", "fabric-live-x64", old) + `,` + job("queued", "fabric-live-x64", old) + `]}';;
  */runs/2/*) echo '{"jobs":[` + job("queued", "fabric-live-x64", fresh) + `]}';;
  */runs/3/*) echo '{"jobs":[` + job("in_progress", "fabric-live-x64", old) + `,` + job("queued", "fabric-live-arm64", old) + `]}';;
  */runs/4/*) echo '{"jobs":[` + job("completed", "ubuntu-26.04", old) + `,` + job("queued", "fabric-live-x64", old) + `]}';;
esac
`
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	before, _ := time.Parse(time.RFC3339, "2027-01-15T07:15:00Z")
	runs, err := strandedRuns(t.Context(), "owner/repo", "fabric-live-x64", before)
	if err != nil || !slices.Equal(runs, []int64{1, 4}) {
		t.Fatalf("stranded runs %v, error %v", runs, err)
	}
}

func TestTheSignalNeedsEverySpan(t *testing.T) {
	a, b := opened(t, 20, 60000), opened(t, 20, 60000)
	pools := []*dispatcher{a.dispatcher, b.dispatcher}
	if got := signalAt(pools, a.clock, false); got != (liveSignal{At: a.clock.UnixMilli(), Up: true}) {
		t.Fatalf("signal %+v", got)
	}
	if signalAt(pools, a.clock, true).Up || signalAt(pools, a.clock.Add(2*heartbeat), false).Up {
		t.Fatal("up while stopping or without a recent check")
	}
	b.setUp(false)
	if signalAt(pools, a.clock, false).Up {
		t.Fatal("up with one Span down")
	}
}

// fakeFabric stands in for the Fabric CLI. It runs the origin agent on this machine, where every member is a process.
const fakeFabric = `#!/bin/sh
if [ "$1" = status ]; then
  echo '{"machines":[{"name":"origin","state":"ready","backends":["wasm","native-vm"]},
    {"name":"one","state":"ready","version":"1.2.3","backends":["native-vm"],"cores":20,"hostCpuPercent":0,"hostAvailableMiB":5000},{"name":"two","state":"ready","backends":[]}]}'
  exit
fi
printf '%s\n' "$@" > "$FABRIC_HOME/args"
while [ "$1" != -- ]; do shift; done
shift
echo $$ > "$FABRIC_HOME/agent.pid"
PATH="$FABRIC_HOME/bin:$PATH" exec "$@"
`

// fakeTool stands in for what a member asks its kernel.
const fakeTool = `#!/bin/sh
case "$1" in
  ^cpu) now=$(date +%s); echo "cpu  $now 0 0 $((now * 2)) $now 0 0 0"; for i in 0 1 2 3; do echo "cpu$i 0 0 0 0"; done;;
  *) echo "MemTotal:       16777216 kB"; echo "MemAvailable:   8388608 kB";;
esac
`

func processSpan(t *testing.T, runner ...string) (spanDir, generation) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("needs node")
	}
	// A Unix socket path has to fit about 100 bytes.
	root, err := os.MkdirTemp("/tmp", "live")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	if err := os.Mkdir(filepath.Join(root, "bin"), 0700); err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{"cli": fakeFabric, "bin/grep": fakeTool} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0700); err != nil {
			t.Fatal(err)
		}
	}
	c := spanConfig{SetID: 1, Fabric: filepath.Join(root, "cli"), Home: root, Image: "sha256:" + strings.Repeat("a", 64),
		Origin: "origin", Members: []string{"one", "two"}, CPUs: 4, MemoryMiB: 8192}
	hosts, err := readHosts(t.Context(), c)
	members := hosts.members(c, time.Now())
	if one := hosts.machines["one"]; one.Version != "1.2.3" || one.Cores != 20 || *one.HostCPUPercent != 0 || *one.HostAvailableMiB != 5000 {
		t.Fatalf("read host load %+v", one)
	}
	if err != nil || !slices.Equal(members, []string{"one"}) {
		t.Fatalf("ready members %v, error %v", members, err)
	}
	g := newGeneration(c, "linux/arm64", runner)
	g.Members, g.Opened = members, time.Now()
	return spanDir(root), g
}

// until polls a live Span until the condition holds or the test's own deadline ends it.
func until(t *testing.T, d spanDir, condition func([]heldSpan) bool) []heldSpan {
	t.Helper()
	for t.Context().Err() == nil {
		held, err := d.list()
		if err != nil {
			t.Fatal(err)
		}
		if condition(held) {
			return held
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("test ended first")
	return nil
}

func TestAHeldSpanRunsPlacedRunnersAndDrains(t *testing.T) {
	d, g := processSpan(t, "/bin/sh", "-c", `cat > "$FABRIC_HOME/$1.in"; echo "$FABRIC_CI_MEMBER,$FABRIC_SPAN_TARGET" > "$FABRIC_HOME/$1.member"
while [ ! -e "$FABRIC_HOME/$1.go" ]; do sleep 0.05; done; echo bye; exit "$(cat "$FABRIC_HOME/$1.go")"`, "launcher")
	if err := d.open(g); err != nil {
		t.Fatal(err)
	}
	held := until(t, d, func(held []heldSpan) bool { return len(held) == 1 && held[0].ready() })
	if len(held[0].status.Loads) != 1 {
		t.Fatal("ready before a member was measured")
	}
	name := held[0].name
	if load := held[0].status.Loads["one"]; load.CPUs != 4 || load.Idle != 2 || load.Waiting != 1 || load.MemoryMiB != 16384 || load.AvailableMiB != 8192 {
		t.Fatalf("measured %+v", load)
	}
	args, err := os.ReadFile(filepath.Join(string(d), "args"))
	if err != nil || !strings.HasPrefix(string(args), "span\n--image\n") || strings.Contains(string(args), "\n--provider\ntwo\n") {
		t.Fatalf("opened with %s, error %v", args, err)
	}
	for _, r := range []StartRequest{{"a", "one", []byte("first\x00bytes")}, {"b", "one", nil}, {"a", "one", []byte("again")}} {
		if err := d.start(name, r); err != nil {
			t.Fatal(err)
		}
	}
	if d.start(name, StartRequest{ID: "c", Member: "two"}) == nil {
		t.Fatal("started a runner on an absent member")
	}
	file := func(name string) string { return filepath.Join(string(d), name) }
	finish := func(id, code string) {
		if err := os.WriteFile(file(id+".part"), []byte(code), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(file(id+".part"), file(id+".go")); err != nil {
			t.Fatal(err)
		}
	}
	finish("a", "7")
	until(t, d, func(held []heldSpan) bool { return held[0].status != nil && held[0].status.Jobs["a"].Done })
	held, err = d.list()
	if err != nil || held[0].status.Jobs["a"].Code != 7 || held[0].status.Jobs["a"].Tail != "bye\n" || held[0].status.Jobs["a"].Member != "one" {
		t.Fatalf("the runner ended as %+v, error %v", held, err)
	}
	if input, err := os.ReadFile(file("a.in")); err != nil || string(input) != "first\x00bytes" {
		t.Fatalf("the runner read %q, error %v", input, err)
	}
	if member, err := os.ReadFile(file("a.member")); err != nil || string(member) != "one,\n" {
		t.Fatalf("the runner was pinned to %q, error %v", member, err)
	}
	if err := errors.Join(d.forget(name, "a"), d.forget(name, "b"), d.drain(name)); err != nil {
		t.Fatal(err)
	}
	held, err = d.list()
	if err != nil || len(held) != 1 || !held[0].status.Draining || len(held[0].status.Jobs) != 1 || held[0].status.Jobs["b"].Done {
		t.Fatalf("a retired Span with one runner: %+v, error %v", held, err)
	}
	if d.start(name, StartRequest{ID: "d", Member: "one"}) == nil {
		t.Fatal("a retired Span took a runner")
	}
	finish("b", "0")
	// The result outlives the Span until it has been read.
	held = until(t, d, func(held []heldSpan) bool { return held[0].status != nil && held[0].status.Jobs["b"].Done })
	if held[0].status.Jobs["b"].Lost {
		t.Fatal("a runner that finished is listed as lost")
	}
	if err := d.forget(name, "b"); err != nil {
		t.Fatal(err)
	}
	until(t, d, func(held []heldSpan) bool { return len(held) == 0 })
	if left, _ := filepath.Glob(file("span-*")); len(left) != 0 {
		t.Fatalf("left %v", left)
	}
}

func TestAKilledRunnerIsLostAndAKilledHolderEndsItsSpan(t *testing.T) {
	d, g := processSpan(t, "/bin/sh", "-c", `echo $$ > "$FABRIC_HOME/pid.part"; mv "$FABRIC_HOME/pid.part" "$FABRIC_HOME/$1.pid"; exec sleep 1000`, "launcher")
	if err := d.open(g); err != nil {
		t.Fatal(err)
	}
	name := until(t, d, func(held []heldSpan) bool { return len(held) == 1 && held[0].ready() && len(held[0].status.Loads) == 1 })[0].name
	if err := d.start(name, StartRequest{ID: "a", Member: "one"}); err != nil {
		t.Fatal(err)
	}
	pid := 0
	until(t, d, func([]heldSpan) bool {
		data, err := os.ReadFile(filepath.Join(string(d), "a.pid"))
		return err == nil && json.Unmarshal(data, &pid) == nil
	})
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	until(t, d, func(held []heldSpan) bool {
		return len(held) == 1 && held[0].status != nil && held[0].status.Jobs["a"].Done && held[0].status.Jobs["a"].Lost
	})
	out, err := exec.Command("pgrep", "-f", "span "+filepath.Join(string(d), name)+"$").Output()
	var holder int
	if err != nil || json.Unmarshal(out, &holder) != nil {
		t.Fatalf("holder process %q, error %v", out, err)
	}
	if group, err := syscall.Getpgid(holder); err != nil || group != holder {
		t.Fatalf("holder %d is in process group %d, which ends with the dispatcher's", holder, group)
	}
	if err := syscall.Kill(holder, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	until(t, d, func(held []heldSpan) bool { return len(held) == 0 })
}

func TestASpanThatEndsReportsItsRunnersLost(t *testing.T) {
	d, g := processSpan(t, "/bin/sh", "-c", "exec sleep 1000", "launcher")
	if err := d.open(g); err != nil {
		t.Fatal(err)
	}
	name := until(t, d, func(held []heldSpan) bool { return len(held) == 1 && held[0].ready() })[0].name
	if err := d.start(name, StartRequest{ID: "a", Member: "one"}); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(string(d), "agent.pid"))
	pid := 0
	if err != nil || json.Unmarshal(data, &pid) != nil {
		t.Fatalf("agent process %q, error %v", data, err)
	}
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	held := until(t, d, func(held []heldSpan) bool {
		return len(held) == 0 || held[0].status != nil && held[0].status.Jobs["a"].Done
	})
	if len(held) != 1 || !held[0].status.Jobs["a"].Lost || !held[0].status.Draining || len(held[0].status.Loads) != 0 {
		t.Fatalf("after the Span ended: %+v", held)
	}
	if err := d.forget(name, "a"); err != nil {
		t.Fatal(err)
	}
	until(t, d, func(held []heldSpan) bool { return len(held) == 0 })
}
