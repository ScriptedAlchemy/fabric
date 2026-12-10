// fabric-span is the in-guest agent of a Fabric span. One binary has three roles: a member that
// speaks the hub protocol on stdin and stdout, the exec supervisor inside a member, and the stub that
// stands in for a process another member runs. See README.md.
package main

import (
	"fmt"
	"os"
)

const usage = `usage:
  fabric-span member --name NAME [--cpus N]
  fabric-span hub-local [--members 1|2] [--cpus A,B] -- COMMAND [ARG ...]`

func main() {
	if execFn() == stubPath {
		os.Exit(runStub())
	}
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	args := os.Args[2:]
	switch os.Args[1] {
	case "member":
		os.Exit(runMember(args))
	case "hub-local":
		os.Exit(runHubLocal(args))
	case "__launch":
		os.Exit(runLauncher())
	case "__start":
		os.Exit(runStart())
	case "wait-status":
		os.Exit(runWaitStatus(args))
	case "spawn-loop":
		os.Exit(runSpawnLoop(args))
	}
	fmt.Fprintln(os.Stderr, usage)
	os.Exit(2)
}
