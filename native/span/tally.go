package main

import (
	"fmt"
	"sort"
	"strings"
)

// tally is the member's own accounting, printed to stderr when it stops.
type tally struct {
	spawned, supervised int
	decisions           map[Reason]int
	local               int // execs the placement rule kept here
	redirected          int
}

// record counts one decision. Where the exec ran comes from the decision itself, so a reason added to Place needs no
// second list. A refused exec ran nowhere: it is counted by reason, and it is neither local nor remote. Its reason is
// recorded as ReasonTargetRefused, whatever refused it.
func (t *tally) record(d Decision) {
	reason := d.Reason
	switch d.Where {
	case Local:
		t.local++
	case Refused:
		reason = ReasonTargetRefused
	}
	t.decisions[reason]++
}

func (t *tally) String() string {
	reasons := []string{}
	for r, n := range t.decisions {
		reasons = append(reasons, fmt.Sprintf("%s:%d", r, n))
	}
	sort.Strings(reasons)
	return fmt.Sprintf("spawned=%d supervised=%d exec-local=%d exec-remote=%d reasons=%s",
		t.spawned, t.supervised, t.local, t.redirected, strings.Join(reasons, ","))
}
