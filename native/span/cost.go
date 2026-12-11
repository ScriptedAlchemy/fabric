package main

import (
	"strings"
	"time"
)

type costHint struct {
	cpu   time.Duration
	local bool
}

func costHintFromEnv(env []string) costHint {
	for _, entry := range env {
		value, ok := strings.CutPrefix(entry, "FABRIC_SPAN_COST=")
		if !ok {
			continue
		}
		if value == "io" {
			return costHint{local: true}
		}
		if value, ok := strings.CutPrefix(value, "cpu:"); ok {
			if cpu, err := time.ParseDuration(value); err == nil && cpu > 0 && cpu <= time.Hour {
				return costHint{cpu: cpu}
			}
		}
		break
	}
	return costHint{}
}

type execCost struct {
	hint    costHint
	cpu     time.Duration // estimated useful serial work
	setup   time.Duration
	known   bool
	warm    bool // this family last cleared the threshold
	explore bool
}

func (c execCost) estimate() (time.Duration, bool) {
	if c.hint.cpu > 0 {
		return c.hint.cpu, true
	}
	return c.cpu, c.known
}

func (c execCost) worthwhile(local, cpus, outstanding, capacity int) bool {
	if c.hint.local {
		return false
	}
	cpu, known := c.estimate()
	if !known || c.setup <= 0 {
		return c.explore
	}
	// Approximate the slowdown from fair CPU sharing with the incoming process.
	// A free CPU gives a factor of 1. Both sides still have the same useful work.
	localShare := max(1, float64(local+1)/float64(cpus))
	remoteShare := max(1, float64(outstanding+1)/float64(capacity))
	saved := float64(cpu) * (localShare - remoteShare)
	// Leave a wider margin to enter than to keep placing the same family.
	margin := 1.25
	if c.warm {
		margin = 1.10
	}
	return saved > float64(c.setup)*margin
}

type familyCost struct {
	cpu   time.Duration
	known bool
	warm  bool
}

// placementCosts is updated under the member lock. Durations use the origin's
// clock except for time spent executing on a peer, which the peer measures itself.
type placementCosts struct {
	families           map[uint64]familyCost
	setup, deviation   time.Duration
	attempt, nextProbe uint64
	probing            bool
}

const maxCostFamilies = 256
const attemptsBetweenProbes = 8

func (p *placementCosts) facts(family uint64, hint costHint, local, cpus, outstanding, capacity int) execCost {
	c := p.families[family]
	return execCost{
		hint: hint, cpu: c.cpu, known: c.known, warm: c.warm, setup: p.setup + p.deviation,
		explore: local >= cpus && outstanding < capacity && !p.probing && p.attempt >= p.nextProbe,
	}
}

func (p *placementCosts) mayProbe(c execCost) bool {
	_, known := c.estimate()
	return c.explore && (!known || c.setup <= 0)
}

func (p *placementCosts) startProbe() {
	p.probing = true
	p.nextProbe = p.attempt + attemptsBetweenProbes
}

func (p *placementCosts) update(family uint64, edit func(*familyCost)) {
	if family == 0 {
		return
	}
	c, found := p.families[family]
	if !found {
		if p.families == nil {
			p.families = make(map[uint64]familyCost)
		}
		if len(p.families) == maxCostFamilies {
			for existing := range p.families {
				delete(p.families, existing)
				break
			}
		}
	}
	edit(&c)
	p.families[family] = c
}

func (p *placementCosts) observe(family uint64, cpu time.Duration) {
	p.update(family, func(c *familyCost) {
		if c.known {
			c.cpu += (cpu - c.cpu) / 8
		} else {
			c.cpu, c.known = cpu, true
		}
	})
}

func (p *placementCosts) observeLocal(family uint64, elapsed time.Duration) {
	// Local wall time includes contention and waits. An early exit bounds the
	// useful serial work. A long exit needs remote CPU measurements or a hint.
	if elapsed > 0 && elapsed <= p.setup {
		p.observe(family, elapsed)
	}
}

func (p *placementCosts) observeRemote(family uint64, elapsed, execution, cpu time.Duration) {
	if setup := elapsed - execution; setup > 0 {
		if p.setup == 0 {
			p.setup = setup
		} else {
			delta := setup - p.setup
			p.setup += delta / 8
			p.deviation += (max(delta, -delta) - p.deviation) / 8
		}
	}
	if execution > 0 {
		// A long wait with little CPU has no reliable benefit from CPU sharing.
		if cpu < execution/2 {
			cpu = 0
		}
		p.observe(family, min(cpu, execution))
	}
}
