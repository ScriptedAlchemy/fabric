package main

import (
	"fmt"
	"sort"
	"strings"
)

type tally struct {
	spawned, supervised int
	decisions           map[Reason]int
	execLocal           int
	redirected          int
}

func (t *tally) record(d Decision) {
	reason := d.Reason
	switch d.Where {
	case Local:
		t.execLocal++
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
		t.spawned, t.supervised, t.execLocal, t.redirected, strings.Join(reasons, ","))
}
