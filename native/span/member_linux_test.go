package main

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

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
