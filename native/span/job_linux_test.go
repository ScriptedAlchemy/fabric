package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"syscall"
	"testing"
)

func TestJobArguments(t *testing.T) {
	got, err := parseJob([]string{"--memory-mib", "512", "--pids", "99", "--cpus", "3", "--bind", "/data/in/:/in:ro", "--bind", "/data/out:/out", "--disk", "/home/runner/_work/", "--cwd", "/work", "--", "npm", "--user", "x"})
	want := jobSpec{MemoryMiB: 512, CPUs: 3, Pids: 99, User: "runner", Binds: []jobBind{{"/data/in", "/in", true}, {"/data/out", "/out", false}}, Disks: []string{"/home/runner/_work"}, Cwd: "/work", Command: []string{"npm", "--user", "x"}}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, %v", got, err)
	}
	limited := func(args ...string) []string { return append([]string{"--memory-mib", "64"}, args...) }
	if spec, err := parseJob(limited("--", "true")); err != nil || spec.Pids != 8192 {
		t.Fatalf("defaults: %+v, %v", spec, err)
	}
	for _, args := range [][]string{{}, {"--"}, {"--", "true"}, {"--memory-mib", "0", "--", "true"}, {"--memory-mib", "-1", "--", "true"},
		limited(), limited("--pids", "x", "--", "true"), limited("--pids", "0", "--", "true"), limited("--cpus", "-1", "--", "true"), limited("--cwd", "work", "--", "true"),
		limited("--disk", "/", "--", "true"), limited("--disk", "work", "--", "true"), limited("--bind", "/a", "--", "true"),
		limited("--bind", "a:/b", "--", "true"), limited("--bind", "/a:/", "--", "true"), limited("--bind", "/a:/b:rw", "--", "true"), limited("--unknown", "--", "true")} {
		if spec, err := parseJob(args); err == nil {
			t.Errorf("accepted %q as %+v", args, spec)
		}
	}
}

func TestReapingSparesRunningAndNewJobs(t *testing.T) {
	jobs := t.TempDir()
	running, ids, lock, err := newJobDir(jobs)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if ids < idsPerJob || ids%idsPerJob != 0 || filepath.Base(running) != "job-"+strconv.Itoa(int(ids)/idsPerJob) {
		t.Fatalf("%s got the IDs from %d", running, ids)
	}
	abandoned, starting, other := filepath.Join(jobs, "job-40001"), filepath.Join(jobs, "job-40002"), filepath.Join(jobs, "keep")
	for _, dir := range []string{filepath.Join(running, "tmp"), filepath.Join(abandoned, "tmp"), starting, filepath.Join(other, "tmp")} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	reapJobs(jobs)
	for dir, kept := range map[string]bool{running: true, abandoned: false, starting: true, other: true} {
		if _, err := os.Stat(dir); (err == nil) != kept {
			t.Errorf("%s kept %t, want %t", dir, err == nil, kept)
		}
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_UN); err != nil {
		t.Fatal(err)
	}
	reapJobs(jobs)
	if _, err := os.Stat(running); err == nil {
		t.Error("an ended job's directory stayed")
	}
}

// The first process's report decides whether an exit status is the command's own.
func TestInitReport(t *testing.T) {
	for _, c := range []struct {
		script       string
		code         int
		started, own bool
	}{
		{"exit 3", 3, false, false},
		// Started, then the first process failed before the command ended.
		{"printf S >&3; exit 2", 125, true, false},
		{"printf 'S\\007\\000\\000\\000' >&3; exit 0", 7, true, true},
		// A command that could not be executed starts and ends in one message.
		{"printf 'S\\176\\000\\000\\000' >&3; exit 0", 126, true, true},
	} {
		child := exec.Command("/bin/sh", "-c", c.script)
		report, err := reportFrom(child, func() {})
		if err != nil {
			t.Fatal(err)
		}
		code, _ := superviseInit(child, report.close)
		status, own := report.result(code)
		if status != c.code || own != c.own || report.ran != c.started {
			t.Errorf("%s: status %d, own %v, started %v", c.script, status, own, report.ran)
		}
	}
}

// A command that cannot be executed gets the status a shell gives it.
func TestStartFailureStatus(t *testing.T) {
	dir := t.TempDir()
	script := filepath.Join(dir, "script")
	if err := os.WriteFile(script, []byte("echo hi\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	wait := func() syscall.WaitStatus { return 0 }
	// A bare name that no directory of PATH holds fails before any exec.
	for name, want := range map[string]int{script: 126, filepath.Join(dir, "missing"): 127, dir: 126, "fabric-no-such-command": 127} {
		if code, own := superviseJob(exec.Command(name), func(os.Signal) {}, wait); code != want || !own {
			t.Errorf("%s: %d, %v", name, code, own)
		}
	}
}
