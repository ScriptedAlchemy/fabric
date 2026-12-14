package main

import "strings"

// Where an exec runs.
type Where int

const (
	Local Where = iota
	Remote
)

// Reason names the rule that decided an exec.
type Reason string

const (
	// Facts the supervisor found that keep an exec local whatever the load.
	ReasonAgent       Reason = "agent"        // the root command's own exec, or a stub that runs its process here
	ReasonNotRunnable Reason = "not-runnable" // missing, not executable, neither ELF nor #!, or outside the stub's root
	ReasonExecAt      Reason = "execveat"     // an execveat with flags or relative to a descriptor
	ReasonNproc       Reason = "nproc"        // the caller is past RLIMIT_NPROC, so its exec fails before the open
	ReasonNamespace   Reason = "namespace"    // the caller is in another network namespace, where the stub cannot reach us
	ReasonNotText     Reason = "not-utf8"     // path, argv, env or cwd that JSON cannot carry
	ReasonWireLimit   Reason = "wire-limit"   // the complete exec exceeds the frame's byte or JSON node limit
	ReasonUnreadable  Reason = "unreadable"   // the caller's memory could not be read or written
	ReasonDevShm      Reason = "dev-shm"      // path, argv or environment names /dev/shm, which each member keeps to itself

	ReasonCredentials  Reason = "credentials-local" // the caller's credentials cannot be carried by the wire
	ReasonTTY          Reason = "stdin-tty"
	ReasonStdin        Reason = "stdin-local" // an input descriptor whose semantics cannot be carried to another member
	ReasonInherited    Reason = "inherited-descriptor"
	ReasonPipeline     Reason = "pipeline" // fd 1 or 2 is a pipe or socket the root command was not started with
	ReasonShortPath    Reason = "short-path"
	ReasonOptOut       Reason = "opt-out"
	ReasonFreeCPU      Reason = "free-cpu"
	ReasonNoRemoteSlot Reason = "no-remote-slot" // no other member has announced capacity
	ReasonLessLoaded   Reason = "less-loaded"    // the origin has fewer runnable processes per vCPU than the other members
	ReasonBreakEven    Reason = "break-even"     // offloading has insufficient expected benefit
	ReasonBusy         Reason = "busy"
	ReasonOptIn        Reason = "opt-in"

	ReasonDeclaredLocal  Reason = "declared-local"  // a declared heavy job, kept here because this side has the smaller share
	ReasonDeclaredRemote Reason = "declared-remote" // a declared heavy job, sent to the other members because they have the smaller share
)

// Preference is the FABRIC_SPAN value in the environment the exec passes on.
type Preference int

const (
	PreferAny    Preference = iota
	PreferLocal             // FABRIC_SPAN=local
	PreferRemote            // FABRIC_SPAN=remote: skip the output pipeline and load checks
)

// ExecFacts is what the supervisor knows about one exec when it decides.
type ExecFacts struct {
	Blocked              Reason // nonempty when a supervisor fact keeps the exec local
	PathLen, StubPathLen int
	StdinTTY             bool
	InheritsDescriptor   bool
	StdioPipe            bool // fd 1 or 2 is a pipe or socket other than the root command's own
	Preference           Preference
	CPUs                 int  // vCPUs the origin member offers
	Declared             bool // the exec declares a heavy job: a cpu hint at or above the floor that it did not inherit
	HeavyLocal           int  // declared jobs kept here that have not exited, not counting this exec's own process
	HeavyRemote          int  // declared jobs on other members that have not exited
	Running              int  // processes running on the origin: the last reading of the guest's runnable tasks plus the execs kept here since
	RemoteRunning        int  // processes running on other members: the last capacity frame's count plus the execs sent that it cannot include
	RemoteCapacity       int  // vCPUs on other members, from the last capacity frame
	Cost                 execCost
}

type Decision struct {
	Where  Where
	Reason Reason
}

// Place applies the placement rule. Rules that always keep an exec local come first.
func Place(f ExecFacts) Decision {
	local := func(r Reason) Decision { return Decision{Local, r} }
	if r := f.blocked(); r != "" {
		return local(r)
	}
	if f.Declared && f.Preference == PreferAny && f.RemoteCapacity > 0 {
		// A hint says how much CPU a job will use, not how many vCPUs. Span assumes a declared job may fill a member and
		// balances declared jobs by their share per vCPU, whatever the load. HeavyLocal/CPUs <= HeavyRemote/RemoteCapacity
		// favors the origin on a tie.
		if f.HeavyLocal*f.RemoteCapacity <= f.HeavyRemote*f.CPUs {
			return local(ReasonDeclaredLocal)
		}
		return Decision{Remote, ReasonDeclaredRemote}
	}
	switch {
	case f.Preference != PreferRemote && f.Running < f.CPUs:
		return local(ReasonFreeCPU)
	case f.RemoteCapacity <= 0:
		return local(ReasonNoRemoteSlot)
	case f.Preference == PreferRemote:
		return Decision{Remote, ReasonOptIn}
	case f.RemoteRunning*f.CPUs >= f.Running*f.RemoteCapacity:
		// RemoteRunning/RemoteCapacity >= Running/CPUs. A burst larger than every vCPU splits in proportion to them.
		return local(ReasonLessLoaded)
	case !f.Cost.worthwhile(f.Running, f.CPUs, f.RemoteRunning, f.RemoteCapacity):
		return local(ReasonBreakEven)
	}
	return Decision{Remote, ReasonBusy}
}

// blocked names the fact that keeps an exec local whatever the load, or is empty.
func (f ExecFacts) blocked() Reason {
	switch {
	case f.Blocked != "":
		return f.Blocked
	case f.StdinTTY:
		return ReasonTTY
	case f.InheritsDescriptor:
		return ReasonInherited
	case f.PathLen < f.StubPathLen:
		return ReasonShortPath
	case f.Preference == PreferLocal:
		return ReasonOptOut
	case f.Preference != PreferRemote && f.StdioPipe:
		return ReasonPipeline
	}
	return ""
}

// countsAsLoad names the decisions that keep an exec here by load. Its process counts in Local until it exits or
// a later exec of it is redirected.
func countsAsLoad(r Reason) bool {
	return r == ReasonFreeCPU || r == ReasonLessLoaded || r == ReasonNoRemoteSlot || r == ReasonBreakEven ||
		r == ReasonDeclaredLocal
}

// preferenceFromEnv reads FABRIC_SPAN the way getenv does: the first entry wins.
func preferenceFromEnv(env []string) Preference {
	for _, entry := range env {
		value, ok := strings.CutPrefix(entry, "FABRIC_SPAN=")
		if !ok {
			continue
		}
		switch value {
		case "local":
			return PreferLocal
		case "remote":
			return PreferRemote
		}
		return PreferAny
	}
	return PreferAny
}
