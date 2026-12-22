package main

import (
	"hash/maphash"
	"testing"
	"time"
)

func TestPlaceBreakEven(t *testing.T) {
	const ms = time.Millisecond
	for _, c := range []struct {
		name            string
		running, remote int
		cost            execCost
		want            Decision
	}{
		{"short CPU", 4, 0, execCost{cpu: 2 * ms, known: true, setup: 10 * ms}, Decision{Local, ReasonBreakEven}},
		{"long CPU", 4, 0, execCost{cpu: 150 * ms, known: true, setup: 10 * ms}, Decision{Remote, ReasonBusy}},
		{"slow offload", 4, 0, execCost{cpu: 150 * ms, known: true, setup: 50 * ms}, Decision{Local, ReasonBreakEven}},
		{"large shared read", 8, 0, execCost{hint: costHint{local: true}, setup: ms}, Decision{Local, ReasonBreakEven}},
		{"no CPU work in the estimate", 4, 0, execCost{known: true, setup: ms}, Decision{Local, ReasonBreakEven}},
		{"other member loaded", 4, 4, execCost{hint: costHint{cpu: time.Second}, setup: ms}, Decision{Local, ReasonLessLoaded}},
		{"near threshold stays local", 4, 0, execCost{cpu: 48 * ms, known: true, setup: 10 * ms}, Decision{Local, ReasonBreakEven}},
		{"above lower threshold stays remote", 4, 0, execCost{cpu: 48 * ms, known: true, warm: true, setup: 10 * ms}, Decision{Remote, ReasonBusy}},
		{"cold hint with little saving", 4, 0, execCost{hint: costHint{cpu: 250 * ms}}, Decision{Local, ReasonBreakEven}},
		{"explicit CPU hint", 4, 0, execCost{hint: costHint{cpu: 90 * ms}, setup: 10 * ms}, Decision{Remote, ReasonBusy}},
		{"unmeasured family", 4, 0, execCost{setup: 10 * ms}, Decision{Local, ReasonBreakEven}},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 4, Running: c.running,
				RemoteCapacity: 4, RemoteRunning: c.remote, Cost: c.cost}
			if got := Place(f); got != c.want {
				t.Fatalf("got %+v, want %+v", got, c.want)
			}
		})
	}
	if !countsAsLoad(ReasonBreakEven) {
		t.Fatal("a process kept for cost must still contribute to origin load")
	}
	f := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 20, Running: 12, RemoteCapacity: 20}
	if got := Place(f); got != (Decision{Local, ReasonFreeCPU}) {
		t.Fatalf("a modest burst on 20 vCPUs went %+v", got)
	}
	f.Preference, f.Cost.hint.local = PreferRemote, true
	if got := Place(f); got != (Decision{Remote, ReasonOptIn}) {
		t.Fatalf("the explicit remote request went %+v", got)
	}
}

func TestPlacementCostObservations(t *testing.T) {
	const ms = time.Millisecond
	var p placementCosts
	const tiny, heavy, waiting, unknown = 1, 2, 3, 4
	p.observeRemote(tiny, 41*ms, ms, ms, false)
	p.observeRemote(heavy, 440*ms, 400*ms, 360*ms, false)
	p.observeRemote(waiting, 440*ms, 400*ms, ms, false)
	p.observeLocal(tiny, 2*ms)
	p.observeLocal(unknown, time.Second)
	facts := func(f uint64) execCost { return p.facts(f, costHint{}) }
	if facts(tiny).setup != 40*ms || facts(tiny).worthwhile(4, 4, 0, 4) || facts(waiting).cpu != 0 {
		t.Fatalf("bad setup, tiny, or waiting observation %+v %+v", facts(tiny), facts(waiting))
	}
	if !facts(heavy).worthwhile(4, 4, 0, 4) || facts(unknown).known {
		t.Fatalf("bad heavy or unknown observation %+v %+v", facts(heavy), facts(unknown))
	}
	probes := func(f uint64) bool {
		_, probe := p.decide(busyProbeFacts(), f, costHint{}, false)
		return probe
	}
	if !probes(unknown) {
		t.Fatal("an unknown family should be able to probe under pressure")
	}
	p.startProbe(unknown)
	p.attempt += attemptsBetweenProbes - 1
	if probes(unknown) {
		t.Fatal("a probe is already outstanding")
	}
	p.probeFamily = 0
	if probes(unknown) {
		t.Fatal("another probe is too soon")
	}
	p.attempt++
	if !probes(unknown) || probes(tiny) {
		t.Fatal("only the unknown family should be eligible to probe")
	}
	p.observeRemote(heavy, 500*ms, 40*ms, 40*ms, false)
	if facts(heavy).setup <= 40*ms {
		t.Fatal("a slower transfer did not raise the measured setup cost")
	}
}

// Local wall time bounds useful work from above, so it can lower an estimate but never raise it. The numbers are from a
// Node child that echoes 2 MiB: a remote run spends 35 ms of its 313 ms on CPU and a contended local run takes 130 ms.
func TestLocalWallTimeNeverRaisesAMeasuredEstimate(t *testing.T) {
	const ms = time.Millisecond
	const echo, small, shrunk = 1, 2, 3
	var p placementCosts
	p.observeRemote(echo, 337*ms, 313*ms, 35*ms, true)
	p.observeRemote(small, 700*ms, 54*ms, 35*ms, true)
	p.observeRemote(shrunk, 400*ms, 300*ms, 280*ms, true)
	p.setup, p.deviation = 200*ms, 0
	for range 24 {
		p.observeLocal(echo, 130*ms)
		p.observeLocal(small, 55*ms)
		p.observeLocal(shrunk, 20*ms)
	}
	if got := p.families[echo].cpu; got != 0 {
		t.Errorf("waiting in contended local runs became %v of useful CPU", got)
	}
	if got := p.families[small].cpu; got != 35*ms {
		t.Errorf("contended local runs changed a 35 ms measurement to %v", got)
	}
	if got := p.families[shrunk].cpu; got >= 40*ms {
		t.Errorf("short local runs left a stale estimate of %v", got)
	}
	p.setup = 40 * ms
	if d, probe := p.decide(busyProbeFacts(), echo, costHint{}, true); d.Reason != ReasonBreakEven || probe {
		t.Errorf("a stream-heavy child went remote again: %+v, probe %v", d, probe)
	}
}

// A family seen only in contended local runs has an upper bound, not a measurement. The bound can show that it is too
// cheap to offload. When it cannot, one remote run measures the family before the model places more of it.
func TestLocalWallTimeAloneOnlyEarnsAProbe(t *testing.T) {
	const ms = time.Millisecond
	const echo, tiny = 1, 2
	facts := busyProbeFacts()
	facts.Running = 16
	p := placementCosts{setup: 150 * ms, attempt: attemptsBetweenProbes}
	p.observeLocal(echo, 130*ms)
	p.observeLocal(tiny, 2*ms)
	if d, probe := p.decide(facts, tiny, costHint{}, true); d.Reason != ReasonBreakEven || probe {
		t.Fatalf("a command bounded at 2 ms left the origin: %+v, probe %v", d, probe)
	}
	if d, probe := p.decide(facts, echo, costHint{}, true); d.Where != Remote || !probe {
		t.Fatalf("a bounded family was not measured first: %+v, probe %v", d, probe)
	}
	p.startProbe(echo)
	if d, probe := p.decide(facts, echo, costHint{}, true); d.Where != Local || probe {
		t.Fatalf("a bound placed a second process during the probe: %+v, probe %v", d, probe)
	}
	// A sibling's result can arrive first. It replaces the bound instead of averaging with it.
	p.observeRemote(echo, 337*ms, 313*ms, 35*ms, false)
	p.probeFamily, p.attempt = 0, p.nextProbe
	if d, probe := p.decide(facts, echo, costHint{}, true); d.Reason != ReasonBreakEven || probe || p.families[echo].cpu != 0 {
		t.Fatalf("a measured waiting family stayed remote: %+v, probe %v, cpu %v", d, probe, p.families[echo].cpu)
	}
}

func TestInterpreterFamilies(t *testing.T) {
	seed := maphash.MakeSeed()
	for _, interpreter := range []string{"/usr/bin/python3", "/bin/python3.14", "/usr/bin/node"} {
		family := func(args ...string) uint64 {
			return hashExecFamily(seed, interpreter, execFamilyKind(interpreter), append([]string{interpreter}, args...))
		}
		wait := family("wait_for_file")
		small := family("cpu_worker", "small-input")
		if wait == small || small != family("cpu_worker", "large-input", "extra") || small != family("--", "cpu_worker") {
			t.Fatalf("%s did not separate programs or keep a script family stable", interpreter)
		}
		var p placementCosts
		p.observeRemote(wait, 440*time.Millisecond, 400*time.Millisecond, time.Millisecond, false)
		if d, probe := p.decide(busyProbeFacts(), wait, costHint{}, true); d.Reason != ReasonBreakEven || probe {
			t.Fatalf("%s waiting script was placed: %+v, probe %v", interpreter, d, probe)
		}
		if d, probe := p.decide(busyProbeFacts(), small, costHint{}, true); d.Where != Remote || !probe {
			t.Fatalf("%s other script could not explore: %+v, probe %v", interpreter, d, probe)
		}
	}
}

func TestCostHintFromEnv(t *testing.T) {
	if got := costHintFromEnv([]string{"FABRIC_SPAN_COST=cpu:2s", "FABRIC_SPAN_COST=io"}); got != (costHint{cpu: 2 * time.Second}) {
		t.Fatalf("CPU hint got %+v", got)
	}
	if got := costHintFromEnv([]string{"FABRIC_SPAN_COST=io"}); got != (costHint{local: true}) {
		t.Fatalf("I/O hint got %+v", got)
	}
	if got := costHintFromEnv([]string{"FABRIC_SPAN_COST=bogus", "FABRIC_SPAN_COST=io"}); got != (costHint{}) {
		t.Fatalf("invalid first hint got %+v", got)
	}
}

// A cold burst takes the ordinary rule and splits by vCPUs. A hint of cpu:5s is below the cold floor of 15 s, so it
// declares no heavy job here, and the 5 vCPU origin and 10 vCPUs elsewhere share 80 execs 27 to 53. The same hint above
// a measured floor declares a job and alternates the members, which TestBurstOfFiveSecondHintsOnBothSidesOfTheFloor covers.
func TestPlaceColdBurst(t *testing.T) {
	for _, c := range []struct {
		name                  string
		remote                int
		hint                  string
		sockets               bool
		wantLocal, wantRemote int
	}{
		{"two peers, a hint below the cold floor", 10, "cpu:5s", false, 27, 53},
		{"one peer", 5, "cpu:1s", false, 40, 40},
		{"short CPU", 10, "cpu:1ms", false, 79, 1},
		{"unknown", 10, "", false, 79, 1},
		{"unknown independent subprocesses", 10, "", true, 70, 10},
		{"shared data", 10, "io", false, 80, 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			const family = 1
			var p placementCosts
			f := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 5, RemoteCapacity: c.remote, SocketStdio: c.sockets}
			hint := costHintFromEnv([]string{"FABRIC_SPAN_COST=" + c.hint})
			reasons := make(map[Reason]int)
			// All execs arrive before the first remote exit supplies a setup sample.
			for range 80 {
				d, probe := p.decide(f, family, hint, true)
				if d.Where == Remote {
					d, probe = p.decide(f, family, hint, false)
				}
				reasons[d.Reason]++
				if d.Where == Remote {
					f.RemoteRunning++
					if probe {
						p.startProbe(family)
					} else {
						p.update(family, func(c *familyCost) { c.warm = true })
					}
				} else if countsAsLoad(d.Reason) {
					f.Running++
				}
			}
			if f.Running != c.wantLocal || f.RemoteRunning != c.wantRemote {
				t.Fatalf("got %d local and %d remote, want %d and %d: %v", f.Running, f.RemoteRunning, c.wantLocal, c.wantRemote, reasons)
			}
		})
	}
}

func TestSocketStdioBurstUsesOnlyTheFamilyBeingMeasured(t *testing.T) {
	var p placementCosts
	facts := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 1, Running: 1, RemoteCapacity: 4, SocketStdio: true}
	p.startProbe(1)
	if d, probe := p.decide(facts, 1, costHint{}, true); d.Where != Remote || probe {
		t.Fatalf("a sibling can use an idle peer without a second probe: %+v (%v)", d, probe)
	}
	if d, probe := p.decide(facts, 2, costHint{}, true); d.Where != Local || probe {
		t.Fatalf("an unrelated family waits for its own probe: %+v (%v)", d, probe)
	}
}

func TestPlaceHintUsesFirstMeasuredSetup(t *testing.T) {
	var p placementCosts
	hint := costHint{cpu: time.Second}
	f := busyProbeFacts()
	if d, probe := p.decide(f, 1, hint, true); d.Where != Remote || probe {
		t.Fatalf("first CPU hint needs no probe: %+v, probe %v", d, probe)
	}
	p.observeRemote(1, 1300*time.Millisecond, time.Second, time.Second, false)
	if d, probe := p.decide(f, 2, hint, true); d.Reason != ReasonBreakEven || probe {
		t.Fatalf("250ms saved cannot cover measured 300ms setup: %+v, probe %v", d, probe)
	}
}

func TestPlaceColdHintWithProbeInFlight(t *testing.T) {
	var p placementCosts
	p.startProbe(1)
	f := busyProbeFacts()
	f.Running = 1000
	for _, c := range []struct {
		hint time.Duration
		want Reason
	}{
		{time.Millisecond, ReasonBreakEven},
		{150 * time.Millisecond, ReasonBreakEven},
		{151 * time.Millisecond, ReasonBusy},
		{time.Second, ReasonBusy},
	} {
		d, probe := p.decide(f, 2, costHint{cpu: c.hint}, true)
		if d.Reason != c.want || probe {
			t.Errorf("hint %v got %+v, probe %v, want %s", c.hint, d, probe, c.want)
		}
	}
}

func TestHeavyFloorIsOneHundredTimesTheOffloadOverhead(t *testing.T) {
	var p placementCosts
	if got := p.heavyFloor(); got != 15*time.Second {
		t.Fatalf("with the initial estimate the floor is %v, want 15s", got)
	}
	p.observeRemote(1, 70*time.Millisecond, 50*time.Millisecond, 50*time.Millisecond, false)
	if p.overhead() != 20*time.Millisecond || p.heavyFloor() != 2*time.Second {
		t.Fatalf("after a 20 ms setup the overhead is %v and the floor %v", p.overhead(), p.heavyFloor())
	}
	// A varying setup raises the floor with its deviation.
	p.observeRemote(1, 150*time.Millisecond, 50*time.Millisecond, 50*time.Millisecond, false)
	if p.overhead() <= 20*time.Millisecond || p.heavyFloor() != 100*p.overhead() {
		t.Fatalf("after a slower setup the overhead is %v and the floor %v", p.overhead(), p.heavyFloor())
	}
}

func TestDeclaresHeavyJobOnlyAtTheFloorAndNeverByInheritance(t *testing.T) {
	const floor = 15 * time.Second
	cost := func(value string) []string { return []string{"HOME=/root", "FABRIC_SPAN_COST=" + value} }
	for _, c := range []struct {
		name     string
		env      []string
		start    string
		readable bool
		reads    int
		want     bool
	}{
		{"just below the floor", cost("cpu:14.999s"), "", true, 0, false},
		{"at the floor", cost("cpu:15s"), "", true, 1, true},
		{"far above the floor", cost("cpu:10m"), "", true, 1, true},
		{"the hint of the job the process runs", cost("cpu:10m"), "FABRIC_SPAN_COST=cpu:10m", true, 1, false},
		{"another job's value is a new declaration", cost("cpu:10m"), "FABRIC_SPAN_COST=cpu:20m", true, 1, true},
		{"an environment that cannot be read", cost("cpu:10m"), "", false, 1, false},
		{"no hint", []string{"HOME=/root"}, "", true, 0, false},
		{"an io hint", cost("io"), "", true, 0, false},
		{"a malformed hint", cost("cpu:soon"), "", true, 0, false},
		{"the first entry decides", append(cost("cpu:1s"), "FABRIC_SPAN_COST=cpu:10m"), "", true, 0, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			reads := 0
			start := func() (string, bool) { reads++; return c.start, c.readable }
			if got := declaresHeavyJob(costHintFromEnv(c.env), floor, c.env, start); got != c.want || reads != c.reads {
				t.Fatalf("declared %v after %d reads, want %v after %d", got, reads, c.want, c.reads)
			}
		})
	}
}
