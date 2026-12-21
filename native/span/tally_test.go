package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"strconv"
	"strings"
	"testing"
	"time"
)

// placed is a decision Place returns for these facts, so the tally is tested on what the supervisor records.
func placed(t *testing.T, f ExecFacts, want Decision) Decision {
	t.Helper()
	base := ExecFacts{PathLen: 9, StubPathLen: 3, CPUs: 4, RemoteCapacity: 4}
	if f.CPUs != 0 {
		base.CPUs = f.CPUs
	}
	f.PathLen, f.StubPathLen, f.CPUs = base.PathLen, base.StubPathLen, base.CPUs
	if f.RemoteCapacity == 0 {
		f.RemoteCapacity = base.RemoteCapacity
	}
	if got := Place(f); got != want {
		t.Fatalf("Place(%+v) = %+v, want %+v", f, got, want)
	}
	return want
}

// reasonConstants lists every Reason constant declared in placement.go.
func reasonConstants(t *testing.T) []Reason {
	t.Helper()
	file, err := parser.ParseFile(token.NewFileSet(), "placement.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	var reasons []Reason
	for _, decl := range file.Decls {
		gen, ok := decl.(*ast.GenDecl)
		if !ok || gen.Tok != token.CONST {
			continue
		}
		for _, spec := range gen.Specs {
			v := spec.(*ast.ValueSpec)
			if id, ok := v.Type.(*ast.Ident); !ok || id.Name != "Reason" {
				continue
			}
			for _, value := range v.Values {
				s, err := strconv.Unquote(value.(*ast.BasicLit).Value)
				if err != nil {
					t.Fatal(err)
				}
				reasons = append(reasons, Reason(s))
			}
		}
	}
	if len(reasons) < 30 {
		t.Fatalf("found only %d reasons in placement.go", len(reasons))
	}
	return reasons
}

func newTally() *tally { return &tally{decisions: map[Reason]int{}} }

// TestTallyCountsWhereTheRuleSentTheExec records every kind of decision Place makes. An exec counts as local only if
// Place kept it here: a declared job sent to the other members and a pinned or opted-in exec are remote, and a refused
// exec ran nowhere.
func TestTallyCountsWhereTheRuleSentTheExec(t *testing.T) {
	const ms = time.Millisecond
	declared := ExecFacts{Declared: true, HeavyLocal: 2}
	pinnedTTY := ExecFacts{Pin: PinRemote, StdinTTY: true}
	decisions := []Decision{
		placed(t, declared, Decision{Remote, ReasonDeclaredRemote}),
		placed(t, declared, Decision{Remote, ReasonDeclaredRemote}),
		placed(t, ExecFacts{Declared: true}, Decision{Local, ReasonDeclaredLocal}),
		placed(t, ExecFacts{Pin: PinRemote}, Decision{Remote, ReasonTarget}),
		placed(t, ExecFacts{Pin: PinLocal}, Decision{Local, ReasonTargetLocal}),
		placed(t, ExecFacts{Pin: PinUnknown}, Decision{Refused, ReasonTargetUnknown}),
		placed(t, ExecFacts{Pin: PinAmbiguous}, Decision{Refused, ReasonTargetAmbiguous}),
		placed(t, pinnedTTY, Decision{Refused, ReasonTTY}),
		placed(t, ExecFacts{Preference: PreferRemote}, Decision{Remote, ReasonOptIn}),
		placed(t, ExecFacts{Preference: PreferLocal}, Decision{Local, ReasonOptOut}),
		placed(t, ExecFacts{Running: 4, Cost: execCost{cpu: 150 * ms, known: true, setup: 10 * ms}}, Decision{Remote, ReasonBusy}),
		placed(t, ExecFacts{Running: 4, Cost: execCost{cpu: 2 * ms, known: true, setup: 10 * ms}}, Decision{Local, ReasonBreakEven}),
		placed(t, ExecFacts{Running: 4, RemoteRunning: 4}, Decision{Local, ReasonLessLoaded}),
		placed(t, ExecFacts{}, Decision{Local, ReasonFreeCPU}),
		placed(t, ExecFacts{Blocked: ReasonAgent}, Decision{Local, ReasonAgent}),
	}
	local, remote, refused := 0, 0, 0
	tl := newTally()
	for _, d := range decisions {
		switch d.Where {
		case Local:
			local++
		case Remote:
			remote++
		case Refused:
			refused++
		}
		tl.record(d)
	}
	if local != 7 || remote != 5 || refused != 3 {
		t.Fatalf("the scenarios hold %d local, %d remote and %d refused", local, remote, refused)
	}
	tl.redirected = remote
	const want = "spawned=0 supervised=0 exec-local=7 exec-remote=5 " +
		"reasons=agent:1,break-even:1,busy:1,declared-local:1,declared-remote:2,free-cpu:1,less-loaded:1,opt-in:1,opt-out:1," +
		"target-local:1,target-refused:3,target:1"
	if got := tl.String(); got != want {
		t.Fatalf("tally line\n got %s\nwant %s", got, want)
	}
	if strings.Count(tl.String(), "exec-local=7") != 1 {
		t.Fatal("exec-local is not reported once")
	}
}

// TestTallyEveryReasonIsClassifiedByPlace sends each Reason constant through the path the supervisor uses for a fact
// that keeps an exec here, and checks the tally files each under the Where Place gave it. A reason that Place only
// returns remote or refused, never as a blocking fact, is found from the decisions above rather than from a second list.
func TestTallyEveryReasonIsClassifiedByPlace(t *testing.T) {
	notBlocking := map[Reason]Where{
		ReasonDeclaredRemote: Remote, ReasonOptIn: Remote, ReasonBusy: Remote, ReasonTarget: Remote,
		ReasonTargetUnknown: Refused, ReasonTargetAmbiguous: Refused, ReasonTargetRefused: Refused,
	}
	for _, r := range reasonConstants(t) {
		if where, ok := notBlocking[r]; ok {
			d := Decision{where, r}
			tl := newTally()
			tl.record(d)
			if tl.local != 0 {
				t.Errorf("%s is %v and counted as local", r, where)
			}
			continue
		}
		// The supervisor's local(r) sets Blocked and asks Place. Place keeps the exec here, or refuses it when the exec
		// was pinned to another member.
		d := Place(ExecFacts{Blocked: r, CPUs: 4, RemoteCapacity: 4})
		if d != (Decision{Local, r}) {
			t.Errorf("Place(Blocked: %s) = %+v, not local for that reason", r, d)
			continue
		}
		tl := newTally()
		tl.record(d)
		if tl.local != 1 || tl.decisions[r] != 1 {
			t.Errorf("%s: local=%d reasons=%v", r, tl.local, tl.decisions)
		}
		pinned := Place(ExecFacts{Blocked: r, Pin: PinRemote, CPUs: 4, RemoteCapacity: 4})
		if pinned != (Decision{Refused, r}) {
			t.Errorf("a pinned exec blocked by %s got %+v", r, pinned)
			continue
		}
		tl = newTally()
		tl.record(pinned)
		if tl.local != 0 || tl.decisions[ReasonTargetRefused] != 1 || len(tl.decisions) != 1 {
			t.Errorf("a refused exec blocked by %s: local=%d reasons=%v", r, tl.local, tl.decisions)
		}
	}
}
