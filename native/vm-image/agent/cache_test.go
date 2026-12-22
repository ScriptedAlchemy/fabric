package main

import (
	"fmt"
	"os"
	"testing"
)

const (
	mib    = 1 << 20
	gib    = 1 << 30
	minute = 6 // turns
)

// guest is a stand-in for the kernel: it holds file cache, loses what the agent evicts, and reads evicted
// pages back at once while work uses them. The agent sees it only through memory.stat.
type guest struct {
	agent           cacheReturn
	cached, inUse   uint64
	readBack, worst uint64
}

func (g *guest) run(turns int) {
	for range turns {
		stat := fmt.Sprintf("anon 7\nfile %d\ninactive_file %d\nactive_file %d\nworkingset_refault_anon 9\nworkingset_refault_file %d\n",
			g.cached+gib, g.cached-g.cached/4, g.cached/4, g.readBack/uint64(os.Getpagesize()))
		evicted := g.agent.next(cacheUse(stat))
		g.worst = max(g.worst, evicted)
		g.cached -= evicted
		if g.cached < g.inUse {
			g.readBack += g.inUse - g.cached
			g.cached = g.inUse
		}
	}
}

func TestAnIdleGuestGivesItsFileCacheBack(t *testing.T) {
	g := guest{cached: 16 * gib}
	g.run(5 * minute)
	if g.cached > 3*gib {
		t.Errorf("%d MiB are left after five minutes", g.cached/mib)
	}
	g.run(10 * minute)
	if g.cached > 128*mib {
		t.Errorf("%d MiB are left after fifteen minutes", g.cached/mib)
	}
}

func TestAHugeCacheLeavesInBoundedSteps(t *testing.T) {
	g := guest{cached: 96 * gib}
	g.run(15 * minute)
	if g.worst > gib {
		t.Errorf("one turn evicts %d MiB", g.worst/mib)
	}
}

func TestWorkThatUsesItsCacheReadsLittleOfItAgain(t *testing.T) {
	g := guest{cached: 4 * gib, inUse: 4 * gib}
	g.run(60 * minute)
	if rate := g.readBack / 3600; rate > 5*mib {
		t.Errorf("the work reads %d KiB back every second", rate>>10)
	}
	g.inUse = 0
	g.run(15 * minute)
	if g.cached > 128*mib {
		t.Errorf("%d MiB are left fifteen minutes after the work ended", g.cached/mib)
	}
}
