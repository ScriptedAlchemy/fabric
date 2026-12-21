package main

import "testing"

func TestTallyCountsWhereTheRuleSentTheExec(t *testing.T) {
	facts := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 4, RemoteCapacity: 4, Declared: true}
	counts := tally{decisions: make(map[Reason]int)}
	counts.record(Place(facts)) // Equal shares keep the first declared job local.
	facts.HeavyLocal++
	counts.record(Place(facts)) // The next job goes to the other member.
	counts.redirected++         // The remote stub connected.
	facts.Pin = PinRemote
	facts.StdinTTY = true
	counts.record(Place(facts)) // A pinned job that needs a terminal runs nowhere.

	const want = "spawned=0 supervised=0 exec-local=1 exec-remote=1 reasons=declared-local:1,declared-remote:1,target-refused:1"
	if got := counts.String(); got != want {
		t.Fatalf("tally line\n got %s\nwant %s", got, want)
	}
}
