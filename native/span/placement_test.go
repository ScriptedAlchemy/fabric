package main

import (
	"testing"
	"time"
)

var cpuBurstCost = execCost{hint: costHint{cpu: time.Second}, setup: time.Millisecond}

func TestPlace(t *testing.T) {
	busy := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 2, Local: 2, RemoteCapacity: 3, Cost: cpuBurstCost}
	with := func(edit func(*ExecFacts)) ExecFacts {
		f := busy
		edit(&f)
		return f
	}
	cases := []struct {
		name  string
		facts ExecFacts
		want  Decision
	}{
		{"busy origin with a free remote slot", busy, Decision{Remote, ReasonBusy}},
		{"free vCPU", with(func(f *ExecFacts) { f.Local = 1 }), Decision{Local, ReasonFreeCPU}},
		{"other members as loaded per vCPU", with(func(f *ExecFacts) { f.Outstanding = 3 }), Decision{Local, ReasonLessLoaded}},
		{"other members over their vCPUs but lighter than the origin", with(func(f *ExecFacts) { f.Outstanding = 4; f.Local = 3 }), Decision{Remote, ReasonBusy}},
		{"no capacity frame yet", with(func(f *ExecFacts) { f.RemoteCapacity = 0 }), Decision{Local, ReasonNoRemoteSlot}},
		{"stdin is a terminal", with(func(f *ExecFacts) { f.StdinTTY = true }), Decision{Local, ReasonTTY}},
		{"inherited descriptor above fd 2", with(func(f *ExecFacts) { f.InheritsDescriptor = true }), Decision{Local, ReasonInherited}},
		{"a pipeline's own pipe on fd 0, 1 or 2", with(func(f *ExecFacts) { f.StdioPipe = true }), Decision{Local, ReasonPipeline}},
		{"a pipeline's own pipe with a free vCPU", with(func(f *ExecFacts) { f.StdioPipe = true; f.Local = 0 }), Decision{Local, ReasonPipeline}},
		{"FABRIC_SPAN=remote in a pipeline", with(func(f *ExecFacts) { f.StdioPipe = true; f.Preference = PreferRemote }), Decision{Remote, ReasonOptIn}},
		{"path shorter than the stub path", with(func(f *ExecFacts) { f.PathLen = 2 }), Decision{Local, ReasonShortPath}},
		{"path as long as the stub path", with(func(f *ExecFacts) { f.PathLen = 3 }), Decision{Remote, ReasonBusy}},
		{"FABRIC_SPAN=local", with(func(f *ExecFacts) { f.Preference = PreferLocal }), Decision{Local, ReasonOptOut}},
		{"FABRIC_SPAN=remote with a free vCPU", with(func(f *ExecFacts) { f.Preference = PreferRemote; f.Local = 0 }), Decision{Remote, ReasonOptIn}},
		{"FABRIC_SPAN=remote without a slot", with(func(f *ExecFacts) { f.Preference = PreferRemote; f.RemoteCapacity = 0 }), Decision{Local, ReasonNoRemoteSlot}},
		{"FABRIC_SPAN=remote past the other members' vCPUs", with(func(f *ExecFacts) { f.Preference = PreferRemote; f.Outstanding = 9 }), Decision{Remote, ReasonOptIn}},
		{"FABRIC_SPAN=remote with a terminal", with(func(f *ExecFacts) { f.Preference = PreferRemote; f.StdinTTY = true }), Decision{Local, ReasonTTY}},
		{"supervisor fact wins over opt-in", with(func(f *ExecFacts) { f.Preference = PreferRemote; f.Blocked = ReasonNotRunnable }), Decision{Local, ReasonNotRunnable}},
		{"wire budget wins over opt-in", with(func(f *ExecFacts) { f.Preference = PreferRemote; f.Blocked = ReasonWireLimit }), Decision{Local, ReasonWireLimit}},
	}
	for _, c := range cases {
		if got := Place(c.facts); got != c.want {
			t.Errorf("%s: got %+v, want %+v", c.name, got, c.want)
		}
	}
}

// placeAll decides one exec and counts its process where it went.
func placeAll(f *ExecFacts) Where {
	d := Place(*f)
	switch {
	case d.Where == Remote:
		f.Outstanding++
	case countsAsLoad(d.Reason):
		f.Local++
	}
	return d.Where
}

// A burst of 80 CPU-bound jobs on two members of five vCPUs each splits evenly. On 2026-12-09 the rule that read
// procs_running kept 75 of 80 on the origin: its first check used the vCPU count in place of the load, and once five
// processes were outstanding that already said the origin was the lighter side.
func TestPlaceSplitsABurst(t *testing.T) {
	for _, c := range []struct{ cpus, remote, jobs, local, out int }{
		{5, 5, 80, 40, 40},
		{5, 10, 90, 30, 60},
		{2, 3, 3, 2, 1},
		{5, 5, 4, 4, 0},
	} {
		f := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: c.cpus, RemoteCapacity: c.remote, Cost: cpuBurstCost}
		for range c.jobs {
			placeAll(&f)
		}
		if f.Local != c.local || f.Outstanding != c.out {
			t.Errorf("%d jobs on %d+%d vCPUs: got %d local and %d remote, want %d and %d",
				c.jobs, c.cpus, c.remote, f.Local, f.Outstanding, c.local, c.out)
		}
	}
}

// make -j10 on 5+5 vCPUs keeps five jobs on each member: each job that ends is replaced on its own side.
func TestPlaceHoldsASteadyJobCount(t *testing.T) {
	f := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 5, RemoteCapacity: 5, Cost: cpuBurstCost}
	var running []Where
	for range 10 {
		running = append(running, placeAll(&f))
	}
	for i := range 1000 {
		// Jobs end in an order that mixes the members unevenly.
		k := (i * 7) % len(running)
		if running[k] == Remote {
			f.Outstanding--
		} else {
			f.Local--
		}
		running[k] = placeAll(&f)
		if f.Local != 5 || f.Outstanding != 5 {
			t.Fatalf("after %d replacements: %d local and %d remote, want 5 and 5", i+1, f.Local, f.Outstanding)
		}
	}
}

// A job's own pipeline stays with it, so its stages count once, as the job does on the other member.
func TestPlaceKeepsAPipelineWithItsJob(t *testing.T) {
	f := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 5, RemoteCapacity: 5, Cost: cpuBurstCost}
	for range 20 {
		if placeAll(&f) == Local {
			for range 2 {
				stage := f
				stage.StdioPipe = true
				if d := Place(stage); d != (Decision{Local, ReasonPipeline}) {
					t.Fatalf("a stage of a local job went %+v", d)
				}
			}
		}
	}
	if f.Local != 10 || f.Outstanding != 10 {
		t.Errorf("got %d local and %d remote jobs, want 10 and 10", f.Local, f.Outstanding)
	}
}

func TestPreferenceFromEnv(t *testing.T) {
	cases := map[string]Preference{
		"":                    PreferAny,
		"FABRIC_SPAN=local":   PreferLocal,
		"FABRIC_SPAN=remote":  PreferRemote,
		"FABRIC_SPAN=other":   PreferAny,
		"XFABRIC_SPAN=local":  PreferAny,
		"FABRIC_SPAN=local ":  PreferAny,
		"PATH=/bin\x00x=y":    PreferAny,
		"FABRIC_SPANX=remote": PreferAny,
	}
	for entry, want := range cases {
		if got := preferenceFromEnv([]string{"A=1", entry}); got != want {
			t.Errorf("%q: got %v, want %v", entry, got, want)
		}
	}
	if got := preferenceFromEnv([]string{"FABRIC_SPAN=remote", "FABRIC_SPAN=local"}); got != PreferRemote {
		t.Errorf("the first FABRIC_SPAN entry decides, as getenv reads it, got %v", got)
	}
}
