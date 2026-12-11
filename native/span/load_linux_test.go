package main

import (
	"testing"
	"time"
)

func TestSpanSamplesWaitingProcesses(t *testing.T) {
	s := &supervisor{m: &member{capacity: 4, cpus: 1}, local: map[int]*localExec{10: {}, 20: {}}}
	now := time.Unix(0, 0)
	one := parseTaskLoad([]byte("10 (worker ) name) S 0 0 0 0 0 0 0 0 0 0 12 5 0 0 0 0 1"))
	multi := parseTaskLoad([]byte("20 (worker) S 0 0 0 0 0 0 0 0 0 0 12 5 0 0 0 0 2"))
	load := func(tgid int) taskLoad {
		if tgid == 10 {
			return one
		}
		return multi
	}
	s.refreshLoad(now, load)
	if s.waiting != 0 {
		t.Fatal("one observation does not show whether a process is using CPU")
	}
	now = now.Add(loadSampleInterval)
	s.refreshLoad(now, load)
	if s.waiting != 1 || !s.local[10].waiting || s.local[20].waiting {
		t.Fatalf("wrong waiting discount %+v %+v", s.local[10], s.local[20])
	}
	now = now.Add(loadSampleInterval)
	one.ticks++
	s.refreshLoad(now, load)
	if s.waiting != 0 {
		t.Fatal("a process that advanced its CPU clock was still discounted")
	}
}
