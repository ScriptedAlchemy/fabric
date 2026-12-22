package main

import (
	"io"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"testing"
)

func TestChildStdinMatchesSpawnMode(t *testing.T) {
	for _, tc := range []struct {
		stdin StdinMode
		mode  os.FileMode
	}{
		{StdinNull, os.ModeDevice | os.ModeCharDevice},
		{StdinEOF, os.ModeNamedPipe},
		{StdinStream, os.ModeNamedPipe},
	} {
		t.Run(string(tc.stdin), func(t *testing.T) {
			fds, err := newPipes(tc.stdin, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer fds.closeAll()
			info, err := fds.child[0].Stat()
			if err != nil || info.Mode().Type() != tc.mode {
				t.Fatalf("stdin type, want %v: stat %v, error %v", tc.mode, info, err)
			}
			if tc.stdin == StdinStream {
				if fds.parent[0] == nil {
					t.Fatal("streaming stdin has no writer")
				}
				return
			}
			if fds.parent[0] != nil {
				t.Fatal("EOF descriptor has a writer")
			}
			if n, err := fds.child[0].Read(make([]byte, 1)); n != 0 || err != io.EOF {
				t.Fatalf("expected EOF, got %d bytes, %v", n, err)
			}
		})
	}
}

func TestSpawnExecutableUsesGuestPathAndWorkingDirectory(t *testing.T) {
	cwd := t.TempDir()
	tools := filepath.Join(cwd, "tools")
	if err := os.Mkdir(tools, 0755); err != nil {
		t.Fatal(err)
	}
	executable := filepath.Join(tools, "build")
	if err := os.WriteFile(executable, []byte("#!/bin/sh\n"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tools, "blocked"), nil, 0644); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		command string
		path    string
		want    string
		err     error
	}{
		{"build", "not-there:tools", executable, nil},
		{"build", tools, executable, nil},
		{"./tools/build", "different", "./tools/build", nil},
		{"missing", "tools", "", syscall.ENOENT},
		{"blocked", "tools", "", syscall.EACCES},
	} {
		got, err := spawnExecutable(Spawn{Path: tc.command, Cwd: cwd, Env: []string{"PATH=" + tc.path}})
		if got != tc.want || err != tc.err {
			t.Errorf("%q on %q: got %q, %v; want %q, %v", tc.command, tc.path, got, err, tc.want, tc.err)
		}
	}
}

func TestRootSpawnAppliesOverridesToTheMembersEnvironment(t *testing.T) {
	own := []string{"PATH=/bin", "HOME=/root", "LANG=C"}
	got := rootSpawn(Spawn{ID: "root", Path: "sh", Env: []string{"HOME=/work", "X=1", "PATH=/usr/bin:/bin", "X=2"},
		Cwd: "/work", Supervise: true}, own)
	want := []string{"LANG=C", "HOME=/work", "PATH=/usr/bin:/bin", "X=2"}
	if !slices.Equal(got.Env, want) || got.Cwd != "/work" {
		t.Errorf("got env %q cwd %q, want %q and /work", got.Env, got.Cwd, want)
	}
	if !slices.Equal(own, []string{"PATH=/bin", "HOME=/root", "LANG=C"}) {
		t.Errorf("the member's own environment changed: %q", own)
	}
	wd, _ := os.Getwd()
	got = rootSpawn(Spawn{ID: "root", Path: "sh", Env: []string{}, Supervise: true}, own)
	if !slices.Equal(got.Env, own) || got.Cwd != wd {
		t.Errorf("no overrides and no cwd: got env %q cwd %q, want %q and %q", got.Env, got.Cwd, own, wd)
	}
	if file, err := spawnExecutable(rootSpawn(Spawn{Path: "sh", Env: []string{"PATH=/nowhere:/bin"}, Supervise: true}, own)); err != nil || file != "/bin/sh" {
		t.Errorf("a bare path resolves on the resulting PATH: got %q, %v", file, err)
	}
}
