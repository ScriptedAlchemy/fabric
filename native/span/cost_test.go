package main

import (
	"hash/maphash"
	"testing"
	"time"
)

func TestPlaceBreakEven(t *testing.T) {
	const ms = time.Millisecond
	for _, c := range []struct {
		name                   string
		local, waiting, remote int
		cost                   execCost
		want                   Decision
	}{
		{"short CPU", 4, 0, 0, execCost{cpu: 2 * ms, known: true, setup: 10 * ms}, Decision{Local, ReasonBreakEven}},
		{"long CPU", 4, 0, 0, execCost{cpu: 150 * ms, known: true, setup: 10 * ms}, Decision{Remote, ReasonBusy}},
		{"slow offload", 4, 0, 0, execCost{cpu: 150 * ms, known: true, setup: 50 * ms}, Decision{Local, ReasonBreakEven}},
		{"large shared read", 8, 0, 0, execCost{hint: costHint{local: true}, setup: ms}, Decision{Local, ReasonBreakEven}},
		{"waiting leaves free CPU", 6, 3, 0, execCost{cpu: 150 * ms, known: true, setup: ms}, Decision{Local, ReasonFreeCPU}},
		{"waiting alone is not CPU work", 4, 0, 0, execCost{known: true, setup: ms}, Decision{Local, ReasonBreakEven}},
		{"other member loaded", 4, 0, 4, execCost{hint: costHint{cpu: time.Second}, setup: ms}, Decision{Local, ReasonLessLoaded}},
		{"near threshold stays local", 4, 0, 0, execCost{cpu: 48 * ms, known: true, setup: 10 * ms}, Decision{Local, ReasonBreakEven}},
		{"above lower threshold stays remote", 4, 0, 0, execCost{cpu: 48 * ms, known: true, warm: true, setup: 10 * ms}, Decision{Remote, ReasonBusy}},
		{"cold hint with little saving", 4, 0, 0, execCost{hint: costHint{cpu: 250 * ms}}, Decision{Local, ReasonBreakEven}},
		{"explicit CPU hint", 4, 0, 0, execCost{hint: costHint{cpu: 90 * ms}, setup: 10 * ms}, Decision{Remote, ReasonBusy}},
		{"unmeasured family", 4, 0, 0, execCost{setup: 10 * ms}, Decision{Local, ReasonBreakEven}},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 4, Local: c.local, Waiting: c.waiting,
				RemoteCapacity: 4, Outstanding: c.remote, Cost: c.cost}
			if got := Place(f); got != c.want {
				t.Fatalf("got %+v, want %+v", got, c.want)
			}
		})
	}
	if !countsAsLoad(ReasonBreakEven) {
		t.Fatal("a process kept for cost must still contribute to origin load")
	}
	f := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 20, Local: 12, RemoteCapacity: 20}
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
	p.probing = false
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

func TestPlaceColdBurst(t *testing.T) {
	for _, c := range []struct {
		name                  string
		remote                int
		hint                  string
		wantLocal, wantRemote int
	}{
		{"two peers", 10, "cpu:5s", 27, 53},
		{"one peer", 5, "cpu:1s", 40, 40},
		{"short CPU", 10, "cpu:1ms", 79, 1},
		{"unknown", 10, "", 79, 1},
		{"shared data", 10, "io", 80, 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			const family = 1
			var p placementCosts
			f := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 5, RemoteCapacity: c.remote}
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
					f.Outstanding++
					if probe {
						p.startProbe(family)
					} else {
						p.update(family, func(c *familyCost) { c.warm = true })
					}
				} else if countsAsLoad(d.Reason) {
					f.Local++
				}
			}
			if f.Local != c.wantLocal || f.Outstanding != c.wantRemote {
				t.Fatalf("got %d local and %d remote, want %d and %d: %v", f.Local, f.Outstanding, c.wantLocal, c.wantRemote, reasons)
			}
		})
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
	f.Local = 1000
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
