package main

import "testing"

func TestTallyCountsWhereTheRuleSentTheExec(t *testing.T) {
	facts := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 4, RemoteCapacity: 4, Declared: true}
	counts := tally{decisions: make(map[Reason]int)}
	record := func(want Decision) {
		t.Helper()
		got := Place(facts)
		if got != want {
			t.Fatalf("Place(%+v) = %+v, want %+v", facts, got, want)
		}
		counts.record(got)
	}
	record(Decision{Local, ReasonDeclaredLocal})
	facts.HeavyLocal++
	record(Decision{Remote, ReasonDeclaredRemote})
	counts.redirected++
	facts.Pin = PinRemote
	facts.StdinTTY = true
	record(Decision{Refused, ReasonTTY})

	const want = "spawned=0 supervised=0 exec-local=1 exec-remote=1 reasons=declared-local:1,declared-remote:1,target-refused:1"
	if got := counts.String(); got != want {
		t.Fatalf("tally line\n got %s\nwant %s", got, want)
	}
}
