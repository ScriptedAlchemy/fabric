package main

import (
	"os"
	"path/filepath"
	"reflect"
	"syscall"
	"testing"
)

func TestJobArguments(t *testing.T) {
	got, err := parseJob([]string{"--memory-mib", "512", "--pids", "99", "--bind", "/data/in/:/in:ro", "--bind", "/data/out:/out", "--cwd", "/work", "--", "npm", "--user", "x"})
	want := jobSpec{MemoryMiB: 512, Pids: 99, User: "runner", Binds: []jobBind{{"/data/in", "/in", true}, {"/data/out", "/out", false}}, Cwd: "/work", Command: []string{"npm", "--user", "x"}}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, %v", got, err)
	}
	for _, args := range [][]string{{}, {"--"}, {"--memory-mib", "-1", "--", "true"}, {"--pids", "x", "--", "true"}, {"--cwd", "work", "--", "true"},
		{"--bind", "/a", "--", "true"}, {"--bind", "a:/b", "--", "true"}, {"--bind", "/a:/", "--", "true"}, {"--bind", "/a:/b:rw", "--", "true"}, {"--unknown", "--", "true"}} {
		if spec, err := parseJob(args); err == nil {
			t.Errorf("accepted %q as %+v", args, spec)
		}
	}
}

func TestReapingSparesRunningAndNewJobs(t *testing.T) {
	jobs := t.TempDir()
	running, lock, err := newJobDir(jobs)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	abandoned, starting, other := filepath.Join(jobs, "job-1"), filepath.Join(jobs, "job-2"), filepath.Join(jobs, "keep")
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
