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
}

func newFakeGitHub(p pool) *fakeGitHub {
	return &fakeGitHub{set: testSet(p), runners: map[string]int{}, busy: map[string]bool{}}
}

func (f *fakeGitHub) GetRunnerScaleSetByID(context.Context, int) (*scaleset.RunnerScaleSet, error) {
	return f.set, nil
}

func (f *fakeGitHub) AcquireJobs(_ context.Context, ids []int64) ([]int64, error) {
	f.set.Statistics.TotalAssignedJobs += len(ids)
	return ids, nil
}

func (f *fakeGitHub) GenerateJitRunnerConfig(_ context.Context, s *scaleset.RunnerScaleSetJitRunnerSetting, id int) (*scaleset.RunnerScaleSetJitRunnerConfig, error) {
	f.minted++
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
		s.status.Loads[member] = MemberLoad{Name: member, CPUs: 20, Idle: idle, MemoryMiB: 65536, AvailableMiB: availableMiB, At: f.now()}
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
}

func newLiveFixture(t *testing.T) *liveFixture {
	p := testPool()
	f := &liveFixture{t: t, github: newFakeGitHub(p), clock: time.Unix(1_800_000_000, 0), members: []string{"one", "two"}}
	f.fake = &fakeSpans{now: func() time.Time { return f.clock }}
	f.restart(spanConfig{SetID: p.setID, Image: "first", Members: f.members}, t.TempDir())
	return f
}

// restart replaces the dispatcher with a new one that knows only what was saved.
func (f *liveFixture) restart(c spanConfig, dir string) {
	d := newDispatcher(testPool(), c, dir, func() {})
	d.spans, d.now = f.fake, func() time.Time { return f.clock }
	d.ready = func(context.Context, spanConfig) ([]string, error) { return f.members, nil }
	d.client, d.session, d.max = f.github, f.github, func(n int) { f.offered = n }
	f.dispatcher = d
}

func (f *liveFixture) step(after time.Duration, msg *scaleset.RunnerScaleSetMessage) {
	f.t.Helper()
	f.clock = f.clock.Add(after)
	for _, s := range f.fake.held {
		if s.status != nil {
			for name, load := range s.status.Loads {
				load.At = f.clock
				s.status.Loads[name] = load
			}
		}
	}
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
	if !f.up() || f.offered != everyJob {
		t.Fatalf("with a ready Span: up %t, offered %d", f.up(), f.offered)
	}
	return f
}

func TestMeasuredRoomDecidesHowManyRunnersStart(t *testing.T) {
	f := opened(t, 20, 60000)
	f.step(liveTick, jobAvailable(slices.Collect(maps.Keys(map[int64]bool{1: true, 2: true, 3: true, 4: true, 5: true, 6: true, 7: true, 8: true, 9: true, 10: true, 11: true, 12: true}))...))
	for _, member := range f.members {
		if n := len(slices.DeleteFunc(slices.Clone(f.fake.started), func(r StartRequest) bool { return r.Member != member })); n != 5 {
			t.Fatalf("%d runners on %s, want 5", n, member)
		}
	}
	// Two members with 20 idle CPUs hold five new runners each until those show what they use.
	if len(f.fake.started) != 10 {
		t.Fatalf("started %d runners, want 10", len(f.fake.started))
	}
	f.step(liveTick, nil)
	if len(f.fake.started) != 10 {
		t.Fatalf("started %d runners before the first ones settled", len(f.fake.started))
	}
	for _, r := range f.fake.started {
		f.github.take(r.ID)
	}
	f.fake.measure("span-1", 3.9, 60000)
	f.step(2*settleTime, nil)
	f.fake.measure("span-1", 20, reserveMemoryMiB+runnerMemoryMiB-1)
	f.step(liveTick, nil)
	if len(f.fake.started) != 10 {
		t.Fatalf("started %d runners without room", len(f.fake.started))
	}
	f.fake.measure("span-1", 19, 60000)
	f.step(liveTick, nil)
	f.step(liveTick, nil)
	if len(f.fake.started) != 12 {
		t.Fatalf("started %d runners with idle members, want every job running", len(f.fake.started))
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
	left, err := f.runners()
	if err != nil || len(left) != 0 || len(jobs) != 0 || len(f.github.runners) != 0 || len(f.fake.started) != 1 {
		t.Fatalf("left state %v, jobs %v, registrations %v, %d starts, error %v", left, jobs, f.github.runners, len(f.fake.started), err)
	}
}

func TestALostRunnerIsNeverReplacedWhileGitHubCountsItsJob(t *testing.T) {
	f := opened(t, 20, 60000)
	f.step(liveTick, jobAvailable(1))
	name := f.fake.started[0].ID
	f.github.take(name)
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
	if len(f.fake.started) != 2 {
		t.Fatalf("%d starts for one new job beside a lost one", len(f.fake.started))
	}
	f.github.finish(name)
	f.step(2*heartbeat, nil)
	if f.github.runners[name] != 0 || len(f.fake.started) != 2 {
		t.Fatalf("after GitHub ended the job: registrations %v, %d starts", f.github.runners, len(f.fake.started))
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

func TestAnOldSpanStillUsesTheMachinesItShares(t *testing.T) {
	f := opened(t, 4, 60000)
	c := f.next.Config
	c.Image = "second"
	f.restart(c, f.dir)
	f.step(reopenAfter, nil)
	f.fake.measure("span-2", 20, 60000)
	f.step(liveTick, jobAvailable(1, 2, 3, 4))
	// The old guest keeps 16 of each machine's 20 CPUs busy, which leaves one runner's worth on each.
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
  echo '{"machines":[{"name":"origin","state":"ready"},{"name":"one","state":"ready"},{"name":"two","state":"unreachable"}]}'
  exit
fi
printf '%s\n' "$@" > "$FABRIC_HOME/args"
while [ "$1" != -- ]; do shift; done
shift
PATH="$FABRIC_HOME/bin:$PATH" exec "$@"
`

// fakeTool stands in for what a member asks its kernel.
const fakeTool = `#!/bin/sh
case "$1" in
  ^cpu) now=$(date +%s); echo "cpu  $now 0 0 $((now * 3)) 0 0 0 0"; for i in 0 1 2 3; do echo "cpu$i 0 0 0 0"; done;;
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
	members, err := readyMembers(t.Context(), c)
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
	d, g := processSpan(t, "/bin/sh", "-c", `cat > "$FABRIC_HOME/$1.in"
while [ ! -e "$FABRIC_HOME/$1.go" ]; do sleep 0.05; done; echo bye; exit "$(cat "$FABRIC_HOME/$1.go")"`, "launcher")
	if err := d.open(g); err != nil {
		t.Fatal(err)
	}
	held := until(t, d, func(held []heldSpan) bool { return len(held) == 1 && held[0].ready() })
	if len(held[0].status.Loads) != 1 {
		t.Fatal("ready before a member was measured")
	}
	name := held[0].name
	if load := held[0].status.Loads["one"]; load.CPUs != 4 || load.Idle != 3 || load.MemoryMiB != 16384 || load.AvailableMiB != 8192 {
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
	if err := syscall.Kill(holder, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	until(t, d, func(held []heldSpan) bool { return len(held) == 0 })
}
