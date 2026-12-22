package main

import (
	"os"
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
