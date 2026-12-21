package main

import (
	"hash/maphash"
	"path"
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

const costPrefix = "FABRIC_SPAN_COST="

// initialOverhead is the estimate of what offloading one exec costs until a remote exit measures it. It is the high end
// of the 49 to 148 ms the first Wasm forced execs took.
const initialOverhead = 150 * time.Millisecond

// heavyJobOverheadShare is how many times the offload overhead a hint must cover to declare a heavy job. Then a wrong
// guess about where the job should run costs at most 1% of its work.
const heavyJobOverheadShare = 100

// overhead is the cost of offloading one exec: the measured setup and its deviation, or initialOverhead before any
// remote exit measured one.
func (p *placementCosts) overhead() time.Duration {
	if p.setup > 0 {
		return p.setup + p.deviation
	}
	return initialOverhead
}

// heavyFloor is the least CPU time a hint can declare for an exec to start a heavy job. It is 15 s with the initial
// overhead estimate and falls as the measured overhead does.
func (p *placementCosts) heavyFloor() time.Duration { return heavyJobOverheadShare * p.overhead() }

// firstCostEntry returns the first FABRIC_SPAN_COST entry, the one costHintFromEnv reads.
func firstCostEntry(env []string) string {
	for _, entry := range env {
		if strings.HasPrefix(entry, costPrefix) {
			return entry
		}
	}
	return ""
}

// declaresHeavyJob reports whether an exec with this hint and environment starts a heavy job. The hint must reach
// floor. An exec whose first FABRIC_SPAN_COST entry is the one in its calling process's own start environment only
// inherits its job's hint, so a job's children are never new jobs. start returns that entry, empty when the start
// environment has none, and false when it cannot be read. An unreadable environment declares nothing. start is called
// only for a hint at or above the floor.
func declaresHeavyJob(hint costHint, floor time.Duration, env []string, start func() (string, bool)) bool {
	if hint.cpu < floor {
		return false
	}
	inherited, readable := start()
	return readable && inherited != firstCostEntry(env)
}

type execCost struct {
	hint  costHint
	cpu   time.Duration // estimated useful serial work
	setup time.Duration
	known bool
	bound bool // cpu is only an upper bound from local runs
	warm  bool // this family last cleared the threshold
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
	// A burst can precede the first remote exit. Use the initial overhead estimate
	// only for CPU hints that exceed it, even under extreme local load.
	if c.setup == 0 && c.hint.cpu > initialOverhead {
		c.setup = initialOverhead
	}
	if !known || c.setup <= 0 {
		return false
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
	cpu      time.Duration
	known    bool
	measured bool // cpu comes from a remote run; otherwise a known cpu is an upper bound from local runs
	warm     bool
	declines uint8 // suitable break-even decisions since the last remote measurement or probe start
}

// placementCosts is updated under the member lock. Durations use the origin's
// clock except for time spent executing on a peer, which the peer measures itself.
type placementCosts struct {
	families           map[uint64]familyCost
	setup, deviation   time.Duration
	attempt, nextProbe uint64
	probeFamily        uint64 // zero when no measurement is in flight
}

const maxCostFamilies = 256
const attemptsBetweenProbes = 8

// Spend at most one in 64 suitable attempts on refreshing a retained cheap
// estimate, including failed probes. This is a policy budget under 2%, not a
// timing result. It keeps recovery inside the issue's 100-attempt reproduction.
const declinesBetweenReprobes = 64

func (p *placementCosts) facts(family uint64, hint costHint) execCost {
	c := p.families[family]
	return execCost{hint: hint, cpu: c.cpu, known: c.known, bound: c.known && !c.measured, warm: c.warm, setup: p.setup + p.deviation}
}

// decide runs on both supervisor passes, but only the first counts an attempt.
// A suitable decline needs a busy origin and a lighter peer with an idle vCPU.
// A family stays due if a different probe is in flight or spacing forbids it.
func (p *placementCosts) decide(f ExecFacts, family uint64, hint costHint, first bool) (Decision, bool) {
	if first && f.Preference == PreferAny && !f.Declared {
		p.attempt++
	}
	f.Cost = p.facts(family, hint)
	// Prefer a placement justified by the model to one that spends probe budget.
	d := Place(f)
	if d.Reason == ReasonBusy && f.Cost.bound && hint.cpu == 0 {
		// A bound can rule a family out but not justify placing it. Measure it like an unknown one.
		f.Cost.known = false
		d = Place(f)
	}
	if d.Reason != ReasonBreakEven {
		return d, false
	}
	if family != 0 && !hint.local && f.RemoteRunning < f.RemoteCapacity {
		c := p.families[family]
		if first && hint.cpu == 0 && c.known && c.declines < declinesBetweenReprobes {
			c.declines++
			p.families[family] = c
		}
		_, known := f.Cost.estimate()
		due := hint.cpu == 0 && c.declines >= declinesBetweenReprobes
		if (!known || f.Cost.setup <= 0 || due) && p.probeFamily == 0 && p.attempt >= p.nextProbe {
			return Decision{Remote, ReasonBusy}, true
		}
		// Independent subprocesses with their own stdio can form a burst from
		// one parent. A child may wait for its siblings before exiting, so a
		// single in-flight measurement cannot gate spare remote CPUs.
		if f.SocketStdio && !known && p.probeFamily == family {
			return Decision{Remote, ReasonBusy}, false
		}
	}
	if f.Cost.warm {
		p.update(family, func(c *familyCost) { c.warm = false })
	}
	return d, false
}

func (p *placementCosts) startProbe(family uint64) {
	p.probeFamily = family
	p.nextProbe = p.attempt + attemptsBetweenProbes
	if _, found := p.families[family]; found {
		p.update(family, func(c *familyCost) { c.declines, c.warm = 0, false })
	}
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

func (c *familyCost) smoothCPU(cpu time.Duration) {
	if c.known {
		c.cpu += (cpu - c.cpu) / 8
	} else {
		c.cpu, c.known = cpu, true
	}
}

func (p *placementCosts) observeLocal(family uint64, elapsed time.Duration) {
	// Local wall time includes contention and waits, so an early exit bounds the
	// useful serial work from above. It can lower an estimate, never raise one. A
	// long exit needs remote CPU measurements or a hint.
	if c := p.families[family]; elapsed > 0 && elapsed <= p.setup && (!c.known || elapsed < c.cpu) {
		p.update(family, func(c *familyCost) { c.smoothCPU(elapsed) })
	}
}

func (p *placementCosts) observeRemote(family uint64, elapsed, execution, cpu time.Duration, probe bool) {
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
		cpu = min(cpu, execution)
		p.update(family, func(c *familyCost) {
			c.declines = 0
			if probe || !c.measured {
				// A purposeful measurement replaces stale work instead of
				// diluting the new sample with the estimate that caused the probe.
				// A first measurement replaces a local bound the same way.
				c.cpu, c.known, c.measured = cpu, true, true
				c.warm = c.warm && !probe
			} else {
				c.smoothCPU(cpu)
			}
		})
	}
}

// execFamilyKind selects the programs for which reading a bounded argv prefix
// is useful. Other programs keep sharing observations across work sizes.
func execFamilyKind(file string) string {
	base := path.Base(file)
	switch base {
	case "sh", "ash", "dash", "bash", "zsh", "exe", "busybox":
		return "shell"
	case "node", "nodejs":
		return "node"
	case "python", "python2", "python3":
		return "python"
	}
	for _, prefix := range []string{"python2.", "python3."} {
		if version, ok := strings.CutPrefix(base, prefix); ok && version != "" {
			if strings.Trim(version, "0123456789") == "" {
				return "python"
			}
		}
	}
	return ""
}

func hashExecFamily(seed maphash.Seed, file, kind string, argv []string) uint64 {
	var key maphash.Hash
	key.SetSeed(seed)
	key.WriteString(file)
	add := func(value string) {
		key.WriteByte(0)
		key.WriteString(value)
	}
	switch kind {
	case "shell":
		if len(argv) != 0 && (file == "/proc/self/exe" || path.Base(file) == "busybox") {
			add(argv[0])
		}
		if len(argv) >= 2 {
			add(argv[1])
			if len(argv) >= 3 && strings.HasPrefix(argv[1], "-") && strings.Contains(argv[1], "c") {
				add(argv[2])
			}
		}
	case "python", "node":
		// Separate direct scripts and common inline or module forms. Hash
		// the entrypoint spelling, not its workload arguments. Do not guess
		// the entrypoint through arbitrary interpreter options.
		if len(argv) < 2 {
			break
		}
		arg := argv[1]
		switch {
		case arg != "" && !strings.HasPrefix(arg, "-"):
			add(arg)
		case arg == "--" && len(argv) >= 3:
			add(argv[2])
		case len(argv) >= 3 && (kind == "python" && (arg == "-m" || arg == "-c") ||
			kind == "node" && (arg == "-e" || arg == "--eval")):
			add(arg)
			add(argv[2])
		}
	}
	return key.Sum64()
}
