package main

import "testing"

func TestPlace(t *testing.T) {
	busy := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 2, Running: 2, RemoteCapacity: 3}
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
		{"other members as loaded per vCPU", with(func(f *ExecFacts) { f.Outstanding = 3 }), Decision{Local, ReasonLessLoaded}},
		{"other members over their vCPUs but lighter than the origin", with(func(f *ExecFacts) { f.Outstanding = 4; f.Running = 3 }), Decision{Remote, ReasonBusy}},
		{"no capacity frame yet", with(func(f *ExecFacts) { f.RemoteCapacity = 0 }), Decision{Local, ReasonNoRemoteSlot}},
		{"stdin is a terminal", with(func(f *ExecFacts) { f.StdinTTY = true }), Decision{Local, ReasonTTY}},
		{"inherited pipe above fd 2", with(func(f *ExecFacts) { f.InheritsPipeOrSocket = true }), Decision{Local, ReasonInheritedPipe}},
		{"path shorter than the stub path", with(func(f *ExecFacts) { f.PathLen = 2 }), Decision{Local, ReasonShortPath}},
		{"path as long as the stub path", with(func(f *ExecFacts) { f.PathLen = 3 }), Decision{Remote, ReasonBusy}},
		{"FABRIC_SPAN=local", with(func(f *ExecFacts) { f.Preference = PreferLocal }), Decision{Local, ReasonOptOut}},
		{"FABRIC_SPAN=remote with a free vCPU", with(func(f *ExecFacts) { f.Preference = PreferRemote; f.Running = 0 }), Decision{Remote, ReasonOptIn}},
		{"FABRIC_SPAN=remote without a slot", with(func(f *ExecFacts) { f.Preference = PreferRemote; f.RemoteCapacity = 0 }), Decision{Local, ReasonNoRemoteSlot}},
		{"FABRIC_SPAN=remote past the other members' vCPUs", with(func(f *ExecFacts) { f.Preference = PreferRemote; f.Outstanding = 9 }), Decision{Remote, ReasonOptIn}},
		{"FABRIC_SPAN=remote with a terminal", with(func(f *ExecFacts) { f.Preference = PreferRemote; f.StdinTTY = true }), Decision{Local, ReasonTTY}},
		{"supervisor fact wins over opt-in", with(func(f *ExecFacts) { f.Preference = PreferRemote; f.Blocked = ReasonNotRunnable }), Decision{Local, ReasonNotRunnable}},
	}
	for _, c := range cases {
		if got := Place(c.facts); got != c.want {
			t.Errorf("%s: got %+v, want %+v", c.name, got, c.want)
		}
	}
}

// A burst of 80 CPU-bound jobs on two members of five vCPUs each splits evenly. On 2026-12-09 the rule that capped
// redirected processes at the other member's vCPUs kept 74 of 80 on the origin.
func TestPlaceSplitsABurst(t *testing.T) {
	f := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 5, RemoteCapacity: 5}
	for i := 0; i < 80; i++ {
		if Place(f).Where == Remote {
			f.Outstanding++
		} else {
			f.Running++
		}
	}
	if f.Running != 40 || f.Outstanding != 40 {
		t.Errorf("got %d local and %d remote, want 40 and 40", f.Running, f.Outstanding)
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
