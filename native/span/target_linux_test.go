package main

import (
	"bufio"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"unsafe"
)

// execStrings lays out a NUL-terminated string and a NULL-terminated vector of them in this process's memory, as an
// exec's arguments are laid out in its caller's, and returns their addresses.
type execStrings struct {
	bytes   [][]byte
	vectors [][]uintptr
}

func (e *execStrings) text(s string) uint64 {
	b := append([]byte(s), 0)
	e.bytes = append(e.bytes, b)
	return uint64(uintptr(unsafe.Pointer(&b[0])))
}

func (e *execStrings) vector(entries ...string) uint64 {
	v := make([]uintptr, 0, len(entries)+1)
	for _, entry := range entries {
		v = append(v, uintptr(e.text(entry)))
	}
	v = append(v, 0)
	e.vectors = append(e.vectors, v)
	return uint64(uintptr(unsafe.Pointer(&v[0])))
}

// decideExec runs the supervisor's decision for an exec of file with env by this thread. The listener is not one, so an
// exec that reaches the point of redirection is found unreadable there, as one whose caller died is.
func decideExec(t *testing.T, s *supervisor, file string, env ...string) (*redirect, Decision, string) {
	t.Helper()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	var mem execStrings
	n := &seccompNotif{Pid: uint32(syscall.Gettid()), Nr: nrExecve}
	n.Args[0], n.Args[1], n.Args[2] = mem.text(file), mem.vector(file), mem.vector(env...)
	r, d, tgid, line := s.decide(-1, n, int(n.Pid), "root")
	runtime.KeepAlive(mem)
	if tgid != os.Getpid() {
		t.Fatalf("decided for process %d", tgid)
	}
	return r, d, line
}

func pinningOrigin(peers ...string) *supervisor {
	m := &member{name: "a", cpus: 4, capacity: 4 * len(peers), peers: peers, routes: map[string]route{}, toHub: newOutbox[Frame]()}
	s := &supervisor{m: m, rewritten: map[int]*redirect{}}
	m.sup = s
	return s
}

func TestOversizedEnvironmentCannotSilentlyLoseItsTarget(t *testing.T) {
	env := make([]string, 1<<16+1)
	env[len(env)-1] = "FABRIC_SPAN_TARGET=b"
	for _, origin := range []*supervisor{pinningOrigin(), pinningOrigin("b")} {
		r, decision, line := decideExec(t, origin, "/bin/sh", env...)
		if r != nil || decision.Where != Refused || !strings.Contains(line, "cannot determine the target") {
			t.Fatalf("got %v %v %q", r, decision, line)
		}
	}
}

func TestPinnedExecRunsOnTheMemberItNamesOrNowhere(t *testing.T) {
	const program, absent = "/bin/sh", "/no/such/program"
	for _, c := range []struct {
		name  string
		peers []string
		file  string
		env   []string
		want  Decision
		line  string
	}{
		{"no pin without a peer", nil, program, []string{"A=1"}, Decision{Local, ReasonNoRemoteSlot}, ""},
		{"the origin's own name without a peer", nil, program, []string{"FABRIC_SPAN_TARGET=a"}, Decision{Local, ReasonTargetLocal}, ""},
		{"the origin's own name with peers", []string{"b", "c"}, program, []string{"FABRIC_SPAN=remote", "FABRIC_SPAN_TARGET=a"}, Decision{Local, ReasonTargetLocal}, ""},
		{"an unknown name without a peer", nil, program, []string{"FABRIC_SPAN_TARGET=b"}, Decision{Refused, ReasonTargetUnknown},
			"fabric-span: FABRIC_SPAN_TARGET=b: no span member has that name; the members are a"},
		{"an unknown name with peers", []string{"b", "c"}, program, []string{"FABRIC_SPAN_TARGET=d"}, Decision{Refused, ReasonTargetUnknown},
			"fabric-span: FABRIC_SPAN_TARGET=d: no span member has that name; the members are a, b, c"},
		{"a name two peers share", []string{"b", "c", "b"}, program, []string{"FABRIC_SPAN_TARGET=b"}, Decision{Refused, ReasonTargetAmbiguous},
			"fabric-span: FABRIC_SPAN_TARGET=b: more than one span member has that name"},
		{"a name a peer shares with the origin", []string{"a"}, program, []string{"FABRIC_SPAN_TARGET=a"}, Decision{Refused, ReasonTargetAmbiguous},
			"fabric-span: FABRIC_SPAN_TARGET=a: more than one span member has that name"},
		// The kernel fails these itself. A shell that tries each PATH directory must not read a refusal for each.
		{"an unknown name for a missing program, without a peer", nil, absent, []string{"FABRIC_SPAN_TARGET=b"}, Decision{Local, ReasonNoRemoteSlot}, ""},
	} {
		s := pinningOrigin(c.peers...)
		r, d, line := decideExec(t, s, c.file, c.env...)
		if r != nil || d != c.want || line != c.line {
			t.Errorf("%s: redirect %v, decision %+v, line %q; want %+v and %q", c.name, r, d, line, c.want, c.line)
		}
		if s.pending != 0 || len(s.rewritten) != 0 {
			t.Errorf("%s: %d redirects were left counted", c.name, s.pending)
		}
	}

	// A pin to another member never ends as an exec kept here. This thread's exec cannot be redirected, so it is refused,
	// whatever fact stops it first.
	s := pinningOrigin("b", "c")
	r, d, line := decideExec(t, s, program, "FABRIC_SPAN=local", "FABRIC_SPAN_TARGET=c")
	if r != nil || d.Where != Refused || !strings.HasPrefix(line, "fabric-span: FABRIC_SPAN_TARGET=c: /bin/sh cannot run on that member: ") {
		t.Fatalf("a pin that cannot be carried: redirect %v, decision %+v, line %q", r, d, line)
	}
	if s.pending != 0 || len(s.rewritten) != 0 || len(s.kept) != 0 || len(s.m.toHub.items) != 0 {
		t.Fatalf("a refused pin left %d redirects, %d kept and %d frames", s.pending, len(s.kept), len(s.m.toHub.items))
	}
	// The same pin on a program that is not there is the kernel's to fail.
	if r, d, line := decideExec(t, s, absent, "FABRIC_SPAN_TARGET=c"); r != nil || d.Where != Local || line != "" {
		t.Fatalf("a pinned exec of a missing program: redirect %v, decision %+v, line %q", r, d, line)
	}
}

// A process that never started on its member is one its stub runs on the origin. A pinned one must not run there: its
// stub ends with the status of a command that could not be run, and is never told that the process did not start.
func TestPinnedStubDoesNotRunItsProcessOnTheOrigin(t *testing.T) {
	refused := "span route refused"
	for _, c := range []struct {
		target string
		want   Exit
	}{
		{"b", Exit{ID: "p", Status: ptr(126)}},
		{"", Exit{ID: "p", Error: &refused, NeverStarted: true}},
	} {
		s := countingSupervisor(t, 4, 4)
		s.pending = 1
		// The stub is a real process whose stderr this test reads, as its parent would.
		r, w, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		stub := exec.Command("sleep", "3600")
		stub.Stderr = w
		if err := stub.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { stub.Process.Kill(); stub.Wait(); r.Close() })
		w.Close()
		s.stubs = map[int]bool{stub.Process.Pid: true}
		link := &stubLink{s: s, id: "p", toStub: newOutbox[Frame](), target: c.target, pid: stub.Process.Pid}
		s.m.routes["p"] = link
		link.deliver(Exit{ID: "p", Error: &refused, NeverStarted: true})
		stub.Process.Kill()
		stub.Wait()
		told, _ := io.ReadAll(r)
		want := ""
		if c.target != "" {
			want = "fabric-span: FABRIC_SPAN_TARGET=b: the process did not start on that member: span route refused\n"
		}
		if string(told) != want {
			t.Fatalf("target %q: the stub's stderr read %q, want %q", c.target, told, want)
		}
		got, ok := link.toStub.items[0].(Exit)
		if len(link.toStub.items) != 1 || !ok || got.ID != c.want.ID || got.NeverStarted != c.want.NeverStarted ||
			(got.Error == nil) != (c.want.Error == nil) || (got.Status == nil) != (c.want.Status == nil) ||
			got.Status != nil && *got.Status != *c.want.Status {
			t.Fatalf("target %q: the stub was sent %+v", c.target, link.toStub.items)
		}
		if s.pending != 0 || s.m.routes["p"] != nil {
			t.Fatalf("target %q: the exit left %d pending", c.target, s.pending)
		}
	}
}

func TestTellTaskWritesOneLineToTheTasksStderr(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	cmd := exec.Command("sleep", "3600")
	cmd.Stderr = w
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cmd.Process.Kill(); cmd.Wait() })
	w.Close()
	// tellTask drops the line without a word when it cannot open the task's stderr, so name that reason here.
	if fd, err := syscall.Open("/proc/"+strconv.Itoa(cmd.Process.Pid)+"/fd/2", syscall.O_WRONLY|syscall.O_CLOEXEC, 0); err != nil {
		t.Fatalf("open the task's stderr: %v", err)
	} else {
		syscall.Close(fd)
	}
	tellTask(cmd.Process.Pid, "fabric-span: refused")
	// With its last writer gone, a pipe without the line reads as ended instead of blocking.
	cmd.Process.Kill()
	if line, err := bufio.NewReader(r).ReadString('\n'); err != nil || line != "fabric-span: refused\n" {
		t.Fatalf("the task's stderr read %q, %v", line, err)
	}
	// A task whose stderr cannot be opened loses the line and nothing else.
	tellTask(1<<22+1, "fabric-span: refused")
}

// A member starts a pinned process only under the name its origin gave.
func TestMemberStartsAPinnedProcessOnlyUnderItsOwnName(t *testing.T) {
	m := &member{name: "b", cpus: 1, routes: map[string]route{}, procs: map[*proc]struct{}{}, toHub: newOutbox[Frame](),
		tally: tally{decisions: map[Reason]int{}}, reporting: true}
	m.handle(Spawn{ID: wireProcessID, Root: wireOtherID, Target: "c", Path: "/bin/true", Argv: []string{"true"}, Env: []string{}, Cwd: "/", Stdin: StdinNull})
	m.startersDone.Wait()
	exit, ok := m.toHub.items[0].(Exit)
	if len(m.toHub.items) != 1 || !ok || exit.ID != wireProcessID || exit.Error == nil || !exit.NeverStarted ||
		*exit.Error != "member b was sent a process pinned to c" {
		t.Fatalf("a process pinned to another name: %+v", m.toHub.items)
	}
	if m.spawns != 1 || len(m.unstarted) != 0 || len(m.routes) != 0 || len(m.procs) != 0 {
		t.Fatalf("the refused spawn left %d spawns, %d unstarted, %d routes", m.spawns, len(m.unstarted), len(m.routes))
	}
}
