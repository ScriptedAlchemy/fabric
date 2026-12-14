// fabric-span is the in-guest agent of a Fabric span. One binary has three roles: a member that
// speaks the hub protocol on stdin and stdout, the exec supervisor inside a member, and the stub that
// stands in for a process another member runs. See README.md.
package main

import (
	"fmt"
	"os"
)

const usage = `usage: fabric-span member --name NAME [--cpus N] [--shared DIR [--work-disk]] [--user USER]`

// proofCommands are the test-only roles of the proof build, which the spanproof tag adds.
var proofCommands map[string]func([]string) int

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
	case "__launch":
		os.Exit(runLauncher())
	case "__start":
		os.Exit(runStart())
	}
	if run, ok := proofCommands[os.Args[1]]; ok {
		os.Exit(run(args))
	}
	fmt.Fprintln(os.Stderr, usage)
	os.Exit(2)
}
