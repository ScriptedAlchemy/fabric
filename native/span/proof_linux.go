//go:build linux && spanproof

// The proof build adds test-only roles to the agent: a hub that starts members of a shipped agent in this guest, and
// its callers. The shipped binary is built without the spanproof tag and has none of them.
package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// forwardProofStdin forwards input only to the root command of hub-local.
func forwardProofStdin(to *outbox[Frame], allow *allowance, rootID string) {
	for {
		n := allow.wait(32 << 10)
		if n == 0 {
			return
		}
		buf := make([]byte, n)
		n, err := os.Stdin.Read(buf)
		if n > 0 {
			allow.spend(n)
			to.push(In{ID: rootID, Data: buf[:n]})
		}
		if err != nil {
			to.push(InEnd{ID: rootID})
			return
		}
	}
}

func init() {
	proofCommands = map[string]func([]string) int{"hub-local": runHubLocal, "wait-status": runWaitStatus,
		"spawn-loop": runSpawnLoop, "listen-unix": runListenUnix, "socket-stdin": runSocketStdin, "dial": runDial,
		"stand-in": runStandIn, "watch": runWatch, "attack": runAttack}
}

// runDial prints what a TCP listener says, or why it cannot be reached. With a second argument the socket is bound to
// that interface.
func runDial(args []string) int {
	dialer := net.Dialer{Timeout: 2 * time.Second}
	if len(args) == 2 {
		dialer.Control = func(_, _ string, c syscall.RawConn) error {
			var bound error
			err := c.Control(func(fd uintptr) { bound = syscall.BindToDevice(int(fd), args[1]) })
			return errors.Join(err, bound)
		}
	}
	conn, err := dialer.Dial("tcp4", args[0])
	if err != nil {
		var reason syscall.Errno
		if errors.As(err, &reason) {
			err = reason
		}
		fmt.Println(err)
		return 1
	}
	defer conn.Close()
	said, _ := io.ReadAll(conn)
	fmt.Print(string(said))
	return 0
}

func runListenUnix(args []string) int {
	if len(args) != 1 {
		return 2
	}
	socket, err := net.Listen("unix", args[0])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	if err := socket.Close(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return 0
}

// runSocketStdin starts a child whose stdin is one end of a socketpair, as Node does. The child writes to that stdin
// before it reads it to the end, and each side reports what reached it.
func runSocketStdin(args []string) int {
	if len(args) == 1 && args[0] == "child" {
		var written int
		var failure error
		syscall.SetNonblock(0, true)
		for buf := make([]byte, 64<<10); failure == nil && written < 4<<20; {
			var n int
			n, failure = syscall.Write(0, buf)
			written += max(n, 0)
		}
		syscall.SetNonblock(0, false)
		read, err := io.Copy(io.Discard, os.Stdin)
		fmt.Printf("child wrote=%d error=%v read=%d end=%v\n", written, failure, read, err)
		return 0
	}
	pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	theirs := os.NewFile(uintptr(pair[1]), "stdin")
	child := exec.Command("/proc/self/exe", "socket-stdin", "child")
	child.Env = append(os.Environ(), "FABRIC_SPAN="+args[0])
	child.Stdin, child.Stdout, child.Stderr = theirs, os.Stdout, os.Stderr
	if err := child.Start(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	theirs.Close()
	received := make(chan int64)
	go func() {
		n, _ := io.Copy(io.Discard, fdReader(pair[0]))
		received <- n
	}()
	const total = 8 << 20
	sent := 0
	for buf := make([]byte, 64<<10); sent < total; {
		// A signal can cut a write short, so the last one may be smaller.
		n, err := syscall.Write(pair[0], buf[:min(len(buf), total-sent)])
		if err != nil {
			fmt.Fprintln(os.Stderr, "parent write:", err)
			break
		}
		sent += n
	}
	syscall.Shutdown(pair[0], syscall.SHUT_WR)
	err = child.Wait()
	fmt.Printf("parent sent=%d received=%d exit=%v\n", sent, <-received, err)
	return 0
}

// fdReader reads a blocking descriptor.
type fdReader int

func (fd fdReader) Read(b []byte) (int, error) {
	n, err := syscall.Read(int(fd), b)
	if err == nil && n == 0 {
		err = io.EOF
	}
	return max(n, 0), err
}

// hubMember is one member process started by hub-local and the frames queued for it.
type hubMember struct {
	name  string
	cmd   *exec.Cmd
	to    *outbox[Frame]
	hello chan Hello
	cpus  int
}

// runHubLocal is a test-only hub: it starts members of the agent at --agent in this guest connected by pipes, runs the
// root command on the first with supervise, relays frames between them and prints the root's output. SIGUSR1 aborts
// the command.
func runHubLocal(args []string) int {
	flags := flag.NewFlagSet("hub-local", flag.ExitOnError)
	agent := flags.String("agent", "", "the fabric-span binary the members run")
	count := flags.Int("members", 2, "members to start, 1 or 2")
	cpus := flags.String("cpus", "", "vCPUs each member offers, comma separated")
	flags.Parse(args)
	command := flags.Args()
	if len(command) == 0 || *agent == "" || *count < 1 || *count > 2 {
		fmt.Fprintln(os.Stderr, "usage: span-proof hub-local --agent PATH [--members 1|2] [--cpus A,B] -- COMMAND [ARG ...]")
		return 2
	}
	file, err := exec.LookPath(command[0])
	if err != nil {
		fmt.Fprintln(os.Stderr, "fabric-span:", err)
		return 127
	}
	shares := strings.Split(*cpus, ",")

	var mu sync.Mutex
	owner := map[string]*hubMember{} // id of a redirected process -> the member that runs it
	sent := map[string]int{}         // id of a redirected process that has not exited -> its number among the spawns sent
	routed := 0                      // spawns received from the origin, which the origin numbers in the same order
	rootExit := make(chan Exit, 1)
	rootID := newProcessID()
	rootStdin := newAllowance()
	var rootClosed [3]bool // read only by the origin's reader
	members := make([]*hubMember, *count)
	// toOwner passes a frame from the origin to the member that runs its process.
	toOwner := func(f Frame) {
		mu.Lock()
		target := owner[frameID(f)]
		mu.Unlock()
		if target != nil {
			target.to.push(f)
		}
	}
	var reading sync.WaitGroup
	for i := range members {
		name := string(rune('a' + i))
		argv := []string{"member", "--name", name}
		if i < len(shares) && shares[i] != "" {
			argv = append(argv, "--cpus", shares[i])
		}
		hm := &hubMember{name: name, cmd: exec.Command(*agent, argv...), to: newOutbox[Frame](), hello: make(chan Hello, 1)}
		hm.cmd.Stderr = os.Stderr
		hm.cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		stdin, _ := hm.cmd.StdinPipe()
		stdout, _ := hm.cmd.StdoutPipe()
		if err := hm.cmd.Start(); err != nil {
			fmt.Fprintln(os.Stderr, "fabric-span:", err)
			return 1
		}
		go func() { frameWriter(hm.to, stdin); stdin.Close() }()
		members[i] = hm
		reading.Add(1)
		go func() {
			defer reading.Done()
			err := frameReader(stdout, func(f Frame) {
				switch v := f.(type) {
				case Hello:
					hm.cpus = v.CPUs
					hm.hello <- v
				case Spawn:
					if v.Root != rootID {
						fmt.Fprintf(os.Stderr, "fabric-span: hub-local: spawn %s names root %q\n", v.ID, v.Root)
						os.Exit(2)
					}
					if len(members) < 2 || hm != members[0] {
						msg := "no member to place it on"
						hm.to.push(Exit{ID: v.ID, Error: &msg, NeverStarted: true})
						return
					}
					if v.Target != "" && v.Target != members[1].name {
						// The origin resolved the name against the members it was told of, so this is a hub it disagrees with.
						sig := int(syscall.SIGKILL)
						hm.to.push(Exit{ID: v.ID, Signal: &sig, Lost: true})
						return
					}
					mu.Lock()
					owner[v.ID] = members[1]
					routed++
					sent[v.ID] = routed
					mu.Unlock()
					members[1].to.push(v)
				case Load:
					// The proof's members share one kernel, so the origin sees that one reading as the other member's.
					if len(members) == 2 && hm == members[1] {
						mu.Lock()
						running := v.Running
						for _, seq := range sent {
							if seq > v.Started {
								running++ // sent to the member, and not yet in its reading
							}
						}
						members[0].to.push(Capacity{Remote: members[1].cpus, Running: running, Routed: routed, Members: []string{members[1].name}})
						mu.Unlock()
					}
				case Credit:
					if v.ID == rootID {
						rootStdin.grant(v.Bytes)
					} else if v.FD == 0 && hm != members[0] {
						members[0].to.push(f)
					} else {
						toOwner(f)
					}
				case InEnd:
					if hm == members[0] {
						toOwner(f)
					} else {
						members[0].to.push(f)
					}
				case In, Signal, Closed:
					toOwner(f)
				case OutEnd:
					members[0].to.push(f)
				case Out:
					if v.ID == rootID {
						out := os.Stdout
						if v.FD == 2 {
							out = os.Stderr
						}
						if rootClosed[v.FD] {
							return
						}
						if _, err := out.Write(v.Data); errors.Is(err, syscall.EPIPE) {
							rootClosed[v.FD] = true
							hm.to.push(Closed{ID: rootID, FD: v.FD})
						} else if len(v.Data) > 0 {
							hm.to.push(Credit{ID: rootID, FD: v.FD, Bytes: int64(len(v.Data))})
						}
						return
					}
					members[0].to.push(f)
				case Stats:
					if v.ID != rootID {
						members[0].to.push(f)
					}
				case Exit:
					if v.ID == rootID {
						rootExit <- v
						return
					}
					mu.Lock()
					delete(owner, v.ID)
					delete(sent, v.ID)
					mu.Unlock()
					members[0].to.push(f)
				}
			})
			if err != nil {
				fmt.Fprintf(os.Stderr, "fabric-span: hub-local: member %s: %v\n", hm.name, err)
				os.Exit(2)
			}
		}()
	}
	var hellos []Hello
	for _, hm := range members {
		hellos = append(hellos, <-hm.hello)
	}
	remote, peers := 0, []string{}
	if len(hellos) == 2 {
		remote, peers = hellos[1].CPUs, []string{hellos[1].Member}
	}
	origin := members[0]
	origin.to.push(Capacity{Remote: remote, Members: peers})
	stdin := StdinStream
	if placedStdin(os.Getpid()) == StdinNull {
		stdin = StdinNull
	}
	// The members inherit this process's environment and directory, so the root command leaves both to them.
	origin.to.push(Spawn{ID: rootID, Path: file, Argv: command, Env: []string{}, Cwd: "", Stdin: stdin, Supervise: true})

	// A closed stdout or stderr is reported to the root command as EPIPE.
	signal.Notify(make(chan os.Signal, 1), syscall.SIGPIPE)
	signals := make(chan os.Signal, 4)
	signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	go func() {
		for sig := range signals {
			origin.to.push(Signal{ID: rootID, Signal: int(sig.(syscall.Signal))})
		}
	}()
	if stdin == StdinStream {
		go forwardProofStdin(origin.to, rootStdin, rootID)
	}
	// SIGUSR1 aborts the command as the client's hub does: SIGKILL to the root and to every process it placed, and
	// to the root's id on the other member for what its placed processes left behind.
	abort := make(chan os.Signal, 1)
	signal.Notify(abort, syscall.SIGUSR1)
	go func() {
		for range abort {
			origin.to.push(Signal{ID: rootID, Signal: int(syscall.SIGKILL)})
			mu.Lock()
			for id, hm := range owner {
				hm.to.push(Signal{ID: id, Signal: int(syscall.SIGKILL)})
			}
			mu.Unlock()
			for _, hm := range members[1:] {
				hm.to.push(Signal{ID: rootID, Signal: int(syscall.SIGKILL)})
			}
		}
	}()

	e := <-rootExit
	for _, hm := range members {
		hm.to.close()
	}
	reading.Wait()
	for _, hm := range members {
		hm.cmd.Wait()
	}
	switch {
	case e.Status != nil:
		fmt.Fprintf(os.Stderr, "fabric-span: hub-local: root exited with status %d\n", *e.Status)
		return *e.Status
	case e.Signal != nil:
		fmt.Fprintf(os.Stderr, "fabric-span: hub-local: root was killed by signal %d\n", *e.Signal)
		return 128 + *e.Signal
	}
	fmt.Fprintf(os.Stderr, "fabric-span: hub-local: root did not start: %s\n", *e.Error)
	return 127
}

// runWaitStatus is a test helper: it starts a command with extra environment entries and prints how it ended.
//
//	span-proof wait-status [KEY=VALUE ...] -- PATH [ARG ...]
func runWaitStatus(args []string) int {
	env := os.Environ()
	for len(args) > 0 && args[0] != "--" {
		env = append([]string{args[0]}, env...)
		args = args[1:]
	}
	if len(args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: span-proof wait-status [KEY=VALUE ...] -- PATH [ARG ...]")
		return 2
	}
	process, err := os.StartProcess(args[1], args[1:], &os.ProcAttr{Env: env, Files: []*os.File{os.Stdin, os.Stdout, os.Stderr}})
	if err != nil {
		var errno syscall.Errno
		if pe, ok := err.(*os.PathError); ok {
			errno, _ = pe.Err.(syscall.Errno)
		}
		fmt.Printf("start-error %d %v\n", int(errno), err)
		return 0
	}
	state, _ := process.Wait()
	ws := state.Sys().(syscall.WaitStatus)
	if ws.Signaled() {
		fmt.Printf("signaled %d\n", int(ws.Signal()))
	} else {
		fmt.Printf("exited %d\n", ws.ExitStatus())
	}
	return 0
}

// runSpawnLoop is a test helper: it starts PATH N times through os/exec, which uses CLONE_VM, with
// FABRIC_SPAN=remote in the child's environment, and fails on the first child that does not exit 0.
func runSpawnLoop(args []string) int {
	if len(args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: span-proof spawn-loop N PATH")
		return 2
	}
	n, _ := strconv.Atoi(args[0])
	// os/exec keeps the last of duplicate entries.
	env := append(os.Environ(), "FABRIC_SPAN=remote")
	for i := range n {
		cmd := exec.Command(args[1])
		cmd.Path = args[1]
		cmd.Env = env
		if err := cmd.Run(); err != nil {
			fmt.Printf("spawn-loop failed at %d: %v\n", i, err)
			return 1
		}
	}
	fmt.Printf("spawn-loop ok %d\n", n)
	return 0
}
