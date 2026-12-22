package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"testing"
	"time"
)

// TestRealSpan runs harmless jobs through the job launcher on a real Span with a stand-in for GitHub. It needs
// FABRIC_LIVE_SPAN_TEST to name a spanConfig file for providers of this architecture with an origin and two members.
// FABRIC_LIVE_SPAN_KILL, when set, is a shell command that ends the provider of the second member.
func TestRealSpan(t *testing.T) {
	path := os.Getenv("FABRIC_LIVE_SPAN_TEST")
	if path == "" {
		t.Skip("needs FABRIC_LIVE_SPAN_TEST")
	}
	data, err := os.ReadFile(path)
	var c spanConfig
	if err != nil || json.Unmarshal(data, &c) != nil || !c.valid() {
		t.Fatalf("invalid Span configuration, error %v", err)
	}
	pools := livePools()
	p := pools[slices.IndexFunc(pools[:], func(p pool) bool { return p.platform == "linux/"+runtime.GOARCH })]
	p.setID = c.SetID
	github := newFakeGitHub(p)
	dir := t.TempDir()
	begin := time.Now()
	say := func(format string, args ...any) {
		t.Helper()
		t.Logf("%6.1f s  "+format, append([]any{time.Since(begin).Seconds()}, args...)...)
	}
	// Each job proves who and where it is, then runs until its Span ends or its time is up.
	script := func(seconds string) []string {
		command := slices.Clone(runnerCommand[:slices.Index(runnerCommand, "--")+1])
		return append(command, "/bin/bash", "-c", `set -e
test "$(tar -tf - | tr '\n' ' ')" = ".runner .credentials .credentials_rsaparams "
test "$(id -un)" = runner; test -z "$FABRIC_SPAN_TARGET"
! timeout 3 bash -c 'echo > /dev/tcp/192.168.0.1/443' 2>/dev/null
touch ~/_work/file; test "$(stat -f -c %T ~/_work)" = ext2/ext3
timeout 10 bash -c 'echo > /dev/tcp/github.com/443'
echo "job ok as $(id -un)"; sleep `+seconds, "job")
	}
	watch := &hostWatch{}
	go watch.follow(t.Context(), c)
	start := func(c spanConfig, runner []string) *dispatcher {
		d := newDispatcher(p, c, dir, func() {})
		d.client, d.session, d.max = github, github, func(int) {}
		d.hosts = watch.read
		d.next = newGeneration(c, p.platform, runner)
		return d
	}
	// GitHub sees a job start with its runner and end just before the runner exits. It hears nothing from a lost one.
	seen := map[string]bool{}
	observe := func(d *dispatcher) {
		held, err := d.spans.list()
		if err != nil {
			t.Fatal(err)
		}
		for _, s := range held {
			if s.status == nil {
				continue
			}
			for name, job := range s.status.Jobs {
				if !seen[name] && github.runners[name] != 0 {
					seen[name] = true
					github.take(name)
				}
				if job.Done && !job.Lost && github.busy[name] {
					github.finish(name)
				}
			}
		}
	}
	step := func(d *dispatcher, ids ...int64) {
		t.Helper()
		observe(d)
		if err := d.Scale(t.Context(), jobAvailable(ids...)); err != nil {
			t.Fatal(err)
		}
	}
	wait := func(d *dispatcher, what string, done func([]heldSpan) bool) []heldSpan {
		t.Helper()
		for t.Context().Err() == nil {
			step(d)
			held, err := d.spans.list()
			if err != nil {
				t.Fatal(err)
			}
			if done(held) {
				say("%s", what)
				return held
			}
			time.Sleep(500 * time.Millisecond)
		}
		t.Fatalf("test ended before: %s", what)
		return nil
	}
	running := func(s heldSpan) int {
		n := 0
		if s.status != nil {
			for _, job := range s.status.Jobs {
				if !job.Done {
					n++
				}
			}
		}
		return n
	}
	t.Cleanup(func() {
		held, _ := spanDir(dir).list()
		for _, s := range held {
			_ = exec.Command("pkill", "-f", "span "+dir+"/"+s.name+"$").Run()
		}
	})

	d := start(c, script("25"))
	first := wait(d, "the first Span is up on both members", func(held []heldSpan) bool {
		return len(held) == 1 && len(d.freshLoads(held[0])) == 2
	})[0]
	for name, load := range first.status.Loads {
		say("%s: %d CPUs, %.1f idle, %d of %d MiB available", name, load.CPUs, load.Idle, load.AvailableMiB, load.MemoryMiB)
	}
	step(d, 1, 2, 3)
	held := wait(d, "two jobs run, one member each, and the third waits for room", func(held []heldSpan) bool { return running(held[0]) == 2 })
	members := []string{}
	for _, job := range held[0].status.Jobs {
		members = append(members, job.Member)
	}
	slices.Sort(members)
	if !slices.Equal(members, c.Members) || d.waiting != 1 {
		t.Fatalf("jobs on %v with %d waiting, want one on each of %v", members, d.waiting, c.Members)
	}
	minted := github.minted
	d = start(c, script("25"))
	step(d)
	if held, _ := d.spans.list(); len(held) != 1 || running(held[0]) != 2 || github.minted != minted {
		t.Fatalf("after a dispatcher restart: %+v, %d minted", held, github.minted)
	}
	say("a new dispatcher found both jobs and started nothing twice")

	// The next Span opens beside the first, whose jobs finish there.
	d = start(c, script("600"))
	d.opened = time.Time{}
	wait(d, "the next Span is up and the first takes no more work", func(held []heldSpan) bool {
		return len(held) == 2 && held[0].status != nil && held[0].status.Draining && held[1].ready()
	})
	wait(d, "the first Span ended with its jobs", func(held []heldSpan) bool { return len(held) == 1 && held[0].name != first.name })
	step(d, 4, 5)
	wait(d, "each member of the next Span runs a job", func(held []heldSpan) bool { return running(held[0]) == 2 })

	if kill := os.Getenv("FABRIC_LIVE_SPAN_KILL"); kill != "" {
		if out, err := exec.Command("sh", "-c", kill).CombinedOutput(); err != nil {
			t.Fatalf("kill a member: %v %s", err, out)
		}
		say("killed the provider of %s", c.Members[1])
		held := wait(d, "a Span runs without the lost member", func(held []heldSpan) bool {
			return len(held) == 1 && len(d.freshLoads(held[0])) == 1
		})
		left := running(held[0])
		counted := 0
		for name := range github.busy {
			if github.runners[name] != 0 {
				counted++
			}
		}
		say("%d job still runs, and GitHub still counts %d", left, counted)
		if counted != 2 {
			t.Fatalf("GitHub counts %d jobs, want the running and the lost one with their registrations", counted)
		}
	}
}
