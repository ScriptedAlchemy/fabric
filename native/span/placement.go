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
	ReasonExecAt      Reason = "execveat"     // a descriptor-relative or AT_EMPTY_PATH exec
	ReasonNotText     Reason = "not-utf8"     // path, argv, env or cwd that JSON cannot carry
	ReasonUnreadable  Reason = "unreadable"   // the caller's memory could not be read or written

	ReasonTTY           Reason = "stdin-tty"
	ReasonInheritedPipe Reason = "inherited-pipe-or-socket"
	ReasonShortPath     Reason = "short-path"
	ReasonOptOut        Reason = "opt-out"
	ReasonFreeCPU       Reason = "free-cpu"
	ReasonNoRemoteSlot  Reason = "no-remote-slot" // no other member has announced capacity
	ReasonLessLoaded    Reason = "less-loaded"    // the origin has fewer runnable processes per vCPU than the other members
	ReasonBusy          Reason = "busy"
	ReasonOptIn         Reason = "opt-in"
)

// Preference is the FABRIC_SPAN value in the environment the exec passes on.
type Preference int

const (
	PreferAny    Preference = iota
	PreferLocal             // FABRIC_SPAN=local
	PreferRemote            // FABRIC_SPAN=remote: skip the free-vCPU check
)

// ExecFacts is what the supervisor knows about one exec when it decides.
type ExecFacts struct {
	Blocked              Reason // nonempty when a supervisor fact keeps the exec local
	PathLen, StubPathLen int
	StdinTTY             bool
	InheritsPipeOrSocket bool
	Preference           Preference
	CPUs                 int // vCPUs the origin member offers
	Running              int // procs_running, not counting the supervisor
	Outstanding          int // redirected processes that have not exited
	RemoteCapacity       int // vCPUs on other members, from the last capacity frame
}

type Decision struct {
	Where  Where
	Reason Reason
}

// Place applies the placement rule. Rules that always keep an exec local come first.
func Place(f ExecFacts) Decision {
	local := func(r Reason) Decision { return Decision{Local, r} }
	switch {
	case f.Blocked != "":
		return local(f.Blocked)
	case f.StdinTTY:
		return local(ReasonTTY)
	case f.InheritsPipeOrSocket:
		return local(ReasonInheritedPipe)
	case f.PathLen < f.StubPathLen:
		return local(ReasonShortPath)
	case f.Preference == PreferLocal:
		return local(ReasonOptOut)
	case f.Preference != PreferRemote && f.Running < f.CPUs:
		return local(ReasonFreeCPU)
	case f.RemoteCapacity <= 0:
		return local(ReasonNoRemoteSlot)
	case f.Preference == PreferRemote:
		return Decision{Remote, ReasonOptIn}
	case f.Outstanding*f.CPUs >= f.Running*f.RemoteCapacity:
		// Outstanding/RemoteCapacity >= Running/CPUs. A burst larger than every vCPU splits in proportion to them.
		return local(ReasonLessLoaded)
	}
	return Decision{Remote, ReasonBusy}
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
