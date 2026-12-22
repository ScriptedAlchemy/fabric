package main

import (
	"hash/maphash"
	"testing"
	"time"
)

var cpuBurstCost = execCost{hint: costHint{cpu: time.Second}, setup: time.Millisecond}

func busyProbeFacts() ExecFacts {
	return ExecFacts{PathLen: 30, StubPathLen: 19, CPUs: 4, Running: 4, RemoteCapacity: 4}
}

func TestPlaceMeasuresAChangedFamilyAgain(t *testing.T) {
	const ms = time.Millisecond
	seed := maphash.MakeSeed()
	run := func(work string) uint64 {
		const file = "/bin/cpu-worker"
		return hashExecFamily(seed, file, execFamilyKind(file), []string{"cpu-worker", work})
	}
	family := run("large-input")
	if family != run("small-input") {
		t.Fatal("changing the input must keep the same family")
	}
	for _, c := range []struct {
		name           string
		execution, cpu time.Duration
	}{{"short", ms, ms}, {"waiting", 400 * ms, ms}} {
		t.Run(c.name, func(t *testing.T) {
			var p placementCosts
			p.observeRemote(family, c.execution+40*ms, c.execution, c.cpu, false)
			f := busyProbeFacts()
			for i := 1; i <= 64; i++ {
				d, probe := p.decide(f, family, costHint{}, true)
				if i < 64 {
					if d.Reason != ReasonBreakEven || probe {
						t.Fatalf("attempt %d put a stale estimate remote: %+v, probe %v", i, d, probe)
					}
					p.observeLocal(family, time.Second)
					continue
				}
				if d.Where != Remote || !probe {
					t.Fatalf("attempt %d could not probe: %+v, probe %v", i, d, probe)
				}
			}
			if d, probe := p.decide(f, family, costHint{}, false); d.Where != Remote || !probe || p.attempt != 64 {
				t.Fatalf("final pass did not retain the probe without counting again: %+v, probe %v, attempts %d", d, probe, p.attempt)
			}
			p.startProbe(family)
			p.probeFamily = 0
			p.observeRemote(family, 290*ms, 250*ms, 240*ms, true)
			// The old moving average would keep this sample below break-even.
			if d, probe := p.decide(f, family, costHint{}, true); d.Reason != ReasonBusy || probe {
				t.Fatalf("fresh CPU measurement did not justify remote work: %+v, probe %v", d, probe)
			}
		})
	}
}

func TestPlaceStableCheapFamilySpendsOneProbePer64Attempts(t *testing.T) {
	for _, c := range []struct {
		name      string
		execution time.Duration
	}{{"short", time.Millisecond}, {"waiting", 400 * time.Millisecond}} {
		t.Run(c.name, func(t *testing.T) {
			const family = 1
			var p placementCosts
			f := busyProbeFacts()
			p.observeRemote(family, c.execution+40*time.Millisecond, c.execution, time.Millisecond, false)
			for i := 1; i <= 6400; i++ {
				d, probe := p.decide(f, family, costHint{}, true)
				if probe != (i%64 == 0) || (d.Where == Remote) != probe {
					t.Fatalf("attempt %d: got %+v, probe %v", i, d, probe)
				}
				if probe {
					p.startProbe(family)
					p.probeFamily = 0
					if i%128 == 0 {
						// Failed or cancelled probes emit no CPU observation.
						continue
					}
					p.observeRemote(family, c.execution+40*time.Millisecond, c.execution, time.Millisecond, true)
				} else {
					p.observeLocal(family, c.execution)
				}
			}
		})
	}
}

func TestPlaceDueProbeRespectsEligibilityAndSpacing(t *testing.T) {
	const family = 1
	var p placementCosts
	f := busyProbeFacts()
	p.observeRemote(family, 41*time.Millisecond, time.Millisecond, time.Millisecond, false)
	for range 63 {
		p.decide(f, family, costHint{}, true)
	}
	for _, c := range []struct {
		edit func(*ExecFacts)
		hint costHint
		want Reason
	}{
		{func(f *ExecFacts) { f.Preference = PreferLocal }, costHint{}, ReasonOptOut},
		{func(f *ExecFacts) { f.Preference = PreferRemote }, costHint{local: true}, ReasonOptIn},
		{func(f *ExecFacts) { f.Running = 3 }, costHint{}, ReasonFreeCPU},
		{func(f *ExecFacts) { f.RemoteCapacity = 0 }, costHint{}, ReasonNoRemoteSlot},
		{func(f *ExecFacts) { f.StdioPipe = true }, costHint{}, ReasonPipeline},
		{func(f *ExecFacts) { f.RemoteRunning = 4 }, costHint{}, ReasonLessLoaded},
		{func(f *ExecFacts) { f.Running = 8; f.RemoteRunning = 4 }, costHint{}, ReasonBreakEven},
		{func(f *ExecFacts) {}, costHint{local: true}, ReasonBreakEven},
		{func(f *ExecFacts) {}, costHint{cpu: time.Millisecond}, ReasonBreakEven},
		{func(f *ExecFacts) {}, costHint{cpu: time.Second}, ReasonBusy},
	} {
		g := f
		c.edit(&g)
		if d, probe := p.decide(g, family, c.hint, true); d.Reason != c.want || probe {
			t.Fatalf("got %+v, probe %v, want %v without a probe", d, probe, c.want)
		}
	}
	if got := p.families[family].declines; got != 63 {
		t.Fatalf("ineligible attempts changed the count to %d", got)
	}
	p.startProbe(2)
	for range 128 {
		if d, probe := p.decide(f, family, costHint{}, true); d.Reason != ReasonBreakEven || probe {
			t.Fatalf("an outstanding probe did not block %+v, probe %v", d, probe)
		}
	}
	if got := p.families[family].declines; got != 64 {
		t.Fatalf("due count did not saturate at 64: %d", got)
	}
	p.probeFamily = 0
	if d, probe := p.decide(f, family, costHint{}, true); d.Where != Remote || !probe {
		t.Fatalf("due probe did not become eligible after release: %+v, probe %v", d, probe)
	}
}

func TestPlace(t *testing.T) {
	busy := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 2, Running: 2, RemoteCapacity: 3, Cost: cpuBurstCost}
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
		{"free vCPU", with(func(f *ExecFacts) { f.Running = 1 }), Decision{Local, ReasonFreeCPU}},
		{"other members as loaded per vCPU", with(func(f *ExecFacts) { f.RemoteRunning = 3 }), Decision{Local, ReasonLessLoaded}},
		{"other members over their vCPUs but lighter than the origin", with(func(f *ExecFacts) { f.RemoteRunning = 4; f.Running = 3 }), Decision{Remote, ReasonBusy}},
		{"no capacity frame yet", with(func(f *ExecFacts) { f.RemoteCapacity = 0 }), Decision{Local, ReasonNoRemoteSlot}},
		{"stdin is a terminal", with(func(f *ExecFacts) { f.StdinTTY = true }), Decision{Local, ReasonTTY}},
		{"inherited descriptor above fd 2", with(func(f *ExecFacts) { f.InheritsDescriptor = true }), Decision{Local, ReasonInherited}},
		{"a pipeline's own pipe on fd 0, 1 or 2", with(func(f *ExecFacts) { f.StdioPipe = true }), Decision{Local, ReasonPipeline}},
		{"a pipeline's own pipe with a free vCPU", with(func(f *ExecFacts) { f.StdioPipe = true; f.Running = 0 }), Decision{Local, ReasonPipeline}},
		{"FABRIC_SPAN=remote in a pipeline", with(func(f *ExecFacts) { f.StdioPipe = true; f.Preference = PreferRemote }), Decision{Remote, ReasonOptIn}},
		{"path shorter than the stub path", with(func(f *ExecFacts) { f.PathLen = 2 }), Decision{Local, ReasonShortPath}},
		{"path as long as the stub path", with(func(f *ExecFacts) { f.PathLen = 3 }), Decision{Remote, ReasonBusy}},
		{"FABRIC_SPAN=local", with(func(f *ExecFacts) { f.Preference = PreferLocal }), Decision{Local, ReasonOptOut}},
		{"FABRIC_SPAN=remote with a free vCPU", with(func(f *ExecFacts) { f.Preference = PreferRemote; f.Running = 0 }), Decision{Remote, ReasonOptIn}},
		{"FABRIC_SPAN=remote without a slot", with(func(f *ExecFacts) { f.Preference = PreferRemote; f.RemoteCapacity = 0 }), Decision{Local, ReasonNoRemoteSlot}},
		{"FABRIC_SPAN=remote past the other members' vCPUs", with(func(f *ExecFacts) { f.Preference = PreferRemote; f.RemoteRunning = 9 }), Decision{Remote, ReasonOptIn}},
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
		f.RemoteRunning++
	case countsAsLoad(d.Reason):
		f.Running++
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
		{20, 20, 80, 40, 40},
	} {
		f := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: c.cpus, RemoteCapacity: c.remote, Cost: cpuBurstCost}
		for range c.jobs {
			placeAll(&f)
		}
		if f.Running != c.local || f.RemoteRunning != c.out {
			t.Errorf("%d jobs on %d+%d vCPUs: got %d local and %d remote, want %d and %d",
				c.jobs, c.cpus, c.remote, f.Running, f.RemoteRunning, c.local, c.out)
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
			f.RemoteRunning--
		} else {
			f.Running--
		}
		running[k] = placeAll(&f)
		if f.Running != 5 || f.RemoteRunning != 5 {
			t.Fatalf("after %d replacements: %d local and %d remote, want 5 and 5", i+1, f.Running, f.RemoteRunning)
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
	if f.Running != 10 || f.RemoteRunning != 10 {
		t.Errorf("got %d local and %d remote jobs, want 10 and 10", f.Running, f.RemoteRunning)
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

func declaredFacts(cpus, capacity, local, remote int) ExecFacts {
	return ExecFacts{PathLen: 30, StubPathLen: 19, CPUs: cpus, RemoteCapacity: capacity, Declared: true, HeavyLocal: local, HeavyRemote: remote}
}

func TestPlaceSendsADeclaredJobToTheSmallerShare(t *testing.T) {
	for _, c := range []struct {
		name  string
		facts ExecFacts
		want  Decision
	}{
		{"an idle origin keeps the first declared job", declaredFacts(20, 20, 0, 0), Decision{Local, ReasonDeclaredLocal}},
		{"the next one goes to the idle peer", declaredFacts(20, 20, 1, 0), Decision{Remote, ReasonDeclaredRemote}},
		{"a tie favors the origin", declaredFacts(20, 20, 1, 1), Decision{Local, ReasonDeclaredLocal}},
		{"a 20 vCPU origin keeps the first of 40 vCPUs elsewhere", declaredFacts(20, 40, 0, 0), Decision{Local, ReasonDeclaredLocal}},
		{"the second goes away", declaredFacts(20, 40, 1, 0), Decision{Remote, ReasonDeclaredRemote}},
		{"the third goes away too", declaredFacts(20, 40, 1, 1), Decision{Remote, ReasonDeclaredRemote}},
		{"equal shares come back to the origin", declaredFacts(20, 40, 1, 2), Decision{Local, ReasonDeclaredLocal}},
		{"two each on equal members", declaredFacts(4, 4, 2, 2), Decision{Local, ReasonDeclaredLocal}},
		{"a peer with a smaller share takes it though the origin has free vCPUs", declaredFacts(20, 20, 3, 0), Decision{Remote, ReasonDeclaredRemote}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := Place(c.facts); got != c.want {
				t.Fatalf("got %+v, want %+v", got, c.want)
			}
		})
	}
}

func TestPlaceKeepsADeclaredJobLocalWithoutAPeerAndLetsTheFixedRulesDecideFirst(t *testing.T) {
	noPeer := declaredFacts(4, 0, 0, 0)
	noPeerBusy := declaredFacts(4, 0, 0, 0)
	noPeerBusy.Running = 4
	with := func(edit func(*ExecFacts)) ExecFacts {
		f := declaredFacts(20, 20, 1, 0)
		edit(&f)
		return f
	}
	for _, c := range []struct {
		name  string
		facts ExecFacts
		want  Decision
	}{
		{"no peer capacity and a free vCPU", noPeer, Decision{Local, ReasonFreeCPU}},
		{"no peer capacity and a full origin", noPeerBusy, Decision{Local, ReasonNoRemoteSlot}},
		{"FABRIC_SPAN=local", with(func(f *ExecFacts) { f.Preference = PreferLocal }), Decision{Local, ReasonOptOut}},
		{"FABRIC_SPAN=remote", with(func(f *ExecFacts) { f.Preference = PreferRemote }), Decision{Remote, ReasonOptIn}},
		{"FABRIC_SPAN=remote on an idle origin", with(func(f *ExecFacts) { f.Preference = PreferRemote; f.HeavyLocal = 0 }), Decision{Remote, ReasonOptIn}},
		{"an io hint declares nothing", with(func(f *ExecFacts) { f.Declared = false; f.Cost = execCost{hint: costHint{local: true}} }), Decision{Local, ReasonFreeCPU}},
		{"an undeclared exec ignores the declared share", with(func(f *ExecFacts) { f.Declared = false }), Decision{Local, ReasonFreeCPU}},
		{"a blocked fact", with(func(f *ExecFacts) { f.Blocked = ReasonAgent }), Decision{Local, ReasonAgent}},
		{"an inherited descriptor", with(func(f *ExecFacts) { f.InheritsDescriptor = true }), Decision{Local, ReasonInherited}},
		{"a pipeline", with(func(f *ExecFacts) { f.StdioPipe = true }), Decision{Local, ReasonPipeline}},
		{"a terminal on stdin", with(func(f *ExecFacts) { f.StdinTTY = true }), Decision{Local, ReasonTTY}},
		{"a path shorter than the stub's", with(func(f *ExecFacts) { f.PathLen = 5 }), Decision{Local, ReasonShortPath}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := Place(c.facts); got != c.want {
				t.Fatalf("got %+v, want %+v", got, c.want)
			}
		})
	}
}

// FABRIC_SPAN_TARGET names one member by the name it advertised. The origin runs an exec that names it, and every other
// outcome is the named member or a refusal: nothing a pin names runs on a member it did not name.
func TestTargetNamesExactlyOneMember(t *testing.T) {
	for _, c := range []struct {
		target, self string
		peers        []string
		want         Pin
	}{
		{"", "a", []string{"b"}, PinNone},
		{"a", "a", []string{"b", "c"}, PinLocal},
		{"a", "a", nil, PinLocal},
		{"b", "a", []string{"b", "c"}, PinRemote},
		{"c", "a", []string{"b", "c"}, PinRemote},
		{"d", "a", []string{"b", "c"}, PinUnknown},
		{"b", "a", nil, PinUnknown},
		{"B", "a", []string{"b"}, PinUnknown},
		{"b", "a", []string{"b", "c", "b"}, PinAmbiguous},
		{"a", "a", []string{"a"}, PinAmbiguous},
	} {
		if got := resolvePin(c.target, c.self, c.peers); got != c.want {
			t.Errorf("resolvePin(%q, %q, %q) = %d, want %d", c.target, c.self, c.peers, got, c.want)
		}
	}
	for _, c := range []struct {
		env  []string
		want string
	}{
		{nil, ""},
		{[]string{"FABRIC_SPAN=remote", "FABRIC_SPAN_TARGET=b", "FABRIC_SPAN_TARGET=c"}, "b"},
		{[]string{"FABRIC_SPAN_TARGET=", "FABRIC_SPAN_TARGET=c"}, ""},
		{[]string{"FABRIC_SPAN_TARGETS=b", "XFABRIC_SPAN_TARGET=b"}, ""},
	} {
		if got := targetFromEnv(c.env); got != c.want {
			t.Errorf("targetFromEnv(%q) = %q, want %q", c.env, got, c.want)
		}
	}
}

func TestPlacePinned(t *testing.T) {
	// An idle origin with loaded peers keeps every unpinned exec, so a remote decision here is the pin's alone.
	idle := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 2, Running: 0, RemoteCapacity: 3, RemoteRunning: 9, Cost: cpuBurstCost}
	if got := Place(idle); got != (Decision{Local, ReasonFreeCPU}) {
		t.Fatalf("the unpinned control went %+v", got)
	}
	with := func(pin Pin, edit func(*ExecFacts)) ExecFacts {
		f := idle
		f.Pin = pin
		if edit != nil {
			edit(&f)
		}
		return f
	}
	for _, c := range []struct {
		name  string
		facts ExecFacts
		want  Decision
	}{
		{"another member, whatever the load", with(PinRemote, nil), Decision{Remote, ReasonTarget}},
		{"another member with FABRIC_SPAN=local", with(PinRemote, func(f *ExecFacts) { f.Preference = PreferLocal }), Decision{Remote, ReasonTarget}},
		{"another member from a pipeline", with(PinRemote, func(f *ExecFacts) { f.StdioPipe = true }), Decision{Remote, ReasonTarget}},
		{"another member as a declared heavy job", with(PinRemote, func(f *ExecFacts) { f.Declared = true }), Decision{Remote, ReasonTarget}},
		{"this member on a busy origin", with(PinLocal, func(f *ExecFacts) { f.Running = 9; f.RemoteRunning = 0 }), Decision{Local, ReasonTargetLocal}},
		{"this member with FABRIC_SPAN=remote", with(PinLocal, func(f *ExecFacts) { f.Preference = PreferRemote }), Decision{Local, ReasonTargetLocal}},
		{"no member", with(PinUnknown, nil), Decision{Refused, ReasonTargetUnknown}},
		{"no member and no peer", with(PinUnknown, func(f *ExecFacts) { f.RemoteCapacity = 0 }), Decision{Refused, ReasonTargetUnknown}},
		{"two members", with(PinAmbiguous, nil), Decision{Refused, ReasonTargetAmbiguous}},
		{"a terminal on stdin", with(PinRemote, func(f *ExecFacts) { f.StdinTTY = true }), Decision{Refused, ReasonTTY}},
		{"an inherited descriptor", with(PinRemote, func(f *ExecFacts) { f.InheritsDescriptor = true }), Decision{Refused, ReasonInherited}},
		{"a path shorter than the stub's", with(PinRemote, func(f *ExecFacts) { f.PathLen = 2 }), Decision{Refused, ReasonShortPath}},
		{"stdin that cannot be carried", with(PinRemote, func(f *ExecFacts) { f.Blocked = ReasonStdin }), Decision{Refused, ReasonStdin}},
		{"a frame past the wire limit", with(PinRemote, func(f *ExecFacts) { f.Blocked = ReasonWireLimit }), Decision{Refused, ReasonWireLimit}},
	} {
		if got := Place(c.facts); got != c.want {
			t.Errorf("%s: got %+v, want %+v", c.name, got, c.want)
		}
		if got := Place(c.facts); countsAsLoad(got.Reason) {
			t.Errorf("%s: a pinned exec counts as load kept here by %s", c.name, got.Reason)
		}
	}
	// A pinned exec spends no probe budget and leaves the cost model as it was.
	var p placementCosts
	if d, probe := p.decide(with(PinRemote, nil), 7, costHint{}, true); d != (Decision{Remote, ReasonTarget}) || probe || len(p.families) != 0 {
		t.Fatalf("the cost model took part in a pin: %+v, probe %v, %d families", d, probe, len(p.families))
	}
}

func TestRefusalNamesTheTargetAndTheCause(t *testing.T) {
	peers := []string{"host-b", "host-c"}
	for _, c := range []struct {
		reason Reason
		want   string
	}{
		{ReasonTargetUnknown, "fabric-span: FABRIC_SPAN_TARGET=nope: no span member has that name; the members are host-a, host-b, host-c"},
		{ReasonTargetAmbiguous, "fabric-span: FABRIC_SPAN_TARGET=nope: more than one span member has that name"},
		{ReasonTTY, "fabric-span: FABRIC_SPAN_TARGET=nope: /bin/make cannot run on that member: its stdin is a terminal; redirect it from /dev/null"},
		{ReasonInherited, "fabric-span: FABRIC_SPAN_TARGET=nope: /bin/make cannot run on that member: it inherits a descriptor above 2 that the member cannot open"},
		{Reason("later-rule"), "fabric-span: FABRIC_SPAN_TARGET=nope: /bin/make cannot run on that member: later-rule"},
	} {
		if got := refusal("nope", "/bin/make", c.reason, "host-a", peers); got != c.want {
			t.Errorf("%s: %q, want %q", c.reason, got, c.want)
		}
	}
	if peers[0] != "host-b" || len(peers) != 2 {
		t.Fatalf("the refusal changed the member list: %q", peers)
	}
}
