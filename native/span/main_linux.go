// fabric-span is the in-guest agent of a Fabric span. See README.md.
package main

import (
	"fmt"
	"os"
	"path/filepath"
)

const usage = `usage: fabric-span member --name NAME [--cpus N] [--shared DIR] [--work-disk] [--user USER]`

// proofCommands are the test-only roles of the proof build, which the spanproof tag adds.
var proofCommands map[string]func([]string) int

func main() {
	if execFn() == stubPath {
		os.Exit(runStub())
	}
	if filepath.Base(os.Args[0]) == "fabric" {
		os.Exit(runDevTerminalClient(os.Args[1:]))
	}
	if filepath.Base(os.Args[0]) == filepath.Base(jobPath) {
		os.Exit(runJobCommand(os.Args[1:]))
	}
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	args := os.Args[2:]
	switch os.Args[1] {
	case "member":
		os.Exit(runMember(args))
	case "terminal":
		os.Exit(runTerminal(args, false))
	case "dev-terminal":
		os.Exit(runTerminal(args, true))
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
