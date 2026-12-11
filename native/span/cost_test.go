package main

import (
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
		{"large shared read", 8, 0, 0, execCost{hint: costHint{local: true}, setup: ms, explore: true}, Decision{Local, ReasonBreakEven}},
		{"waiting leaves free CPU", 6, 3, 0, execCost{cpu: 150 * ms, known: true, setup: ms}, Decision{Local, ReasonFreeCPU}},
		{"waiting alone is not CPU work", 4, 0, 0, execCost{known: true, setup: ms, explore: true}, Decision{Local, ReasonBreakEven}},
		{"other member loaded", 4, 0, 4, execCost{hint: costHint{cpu: time.Second}, setup: ms}, Decision{Local, ReasonLessLoaded}},
		{"near threshold stays local", 4, 0, 0, execCost{cpu: 48 * ms, known: true, setup: 10 * ms}, Decision{Local, ReasonBreakEven}},
		{"above lower threshold stays remote", 4, 0, 0, execCost{cpu: 48 * ms, known: true, warm: true, setup: 10 * ms}, Decision{Remote, ReasonBusy}},
		{"explicit CPU hint", 4, 0, 0, execCost{hint: costHint{cpu: 90 * ms}, setup: 10 * ms}, Decision{Remote, ReasonBusy}},
		{"unmeasured family", 4, 0, 0, execCost{setup: 10 * ms}, Decision{Local, ReasonBreakEven}},
		{"probe unmeasured family", 4, 0, 0, execCost{explore: true}, Decision{Remote, ReasonBusy}},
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
	f := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 20, Local: 12, RemoteCapacity: 20, Cost: execCost{explore: true}}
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
	p.observeRemote(tiny, 41*ms, ms, ms)
	p.observeRemote(heavy, 440*ms, 400*ms, 360*ms)
	p.observeRemote(waiting, 440*ms, 400*ms, ms)
	p.observeLocal(tiny, 2*ms)
	p.observeLocal(unknown, time.Second)
	facts := func(f uint64) execCost { return p.facts(f, costHint{}, 4, 4, 0, 4) }
	if facts(tiny).setup != 40*ms || facts(tiny).worthwhile(4, 4, 0, 4) || facts(waiting).cpu != 0 {
		t.Fatalf("bad setup, tiny, or waiting observation %+v %+v", facts(tiny), facts(waiting))
	}
	if !facts(heavy).worthwhile(4, 4, 0, 4) || facts(unknown).known {
		t.Fatalf("bad heavy or unknown observation %+v %+v", facts(heavy), facts(unknown))
	}
	if !p.mayProbe(facts(unknown)) {
		t.Fatal("an unknown family should be able to probe under pressure")
	}
	p.startProbe()
	p.attempt += attemptsBetweenProbes - 1
	if p.mayProbe(facts(unknown)) {
		t.Fatal("a probe is already outstanding")
	}
	p.probing = false
	if p.mayProbe(facts(unknown)) {
		t.Fatal("another probe is too soon")
	}
	p.attempt++
	if !p.mayProbe(facts(unknown)) || p.mayProbe(facts(tiny)) {
		t.Fatal("only the unknown family should be eligible to probe")
	}
	p.observeRemote(heavy, 500*ms, 40*ms, 40*ms)
	if facts(heavy).setup <= 40*ms {
		t.Fatal("a slower transfer did not raise the measured setup cost")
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
