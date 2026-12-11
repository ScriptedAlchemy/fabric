package main

import (
	"testing"
)

func TestRootStdioIdentitiesAreScopedAndRetired(t *testing.T) {
	s := &supervisor{rootStdio: map[string]map[string]struct{}{}}
	s.retainRootStdio("root-a", "pipe:[100]")
	s.retainRootStdio("root-a", "pipe:[100]")
	s.retainRootStdio("root-a", "socket:[101]")
	s.retainRootStdio("root-b", "pipe:[100]")

	if _, ok := s.rootStdio["root-a"]["pipe:[100]"]; !ok {
		t.Fatal("root-a pipe identity was missing")
	}
	if len(s.rootStdio["root-a"]) != 2 {
		t.Fatalf("root-a identities = %d, want 2", len(s.rootStdio["root-a"]))
	}
	if _, ok := s.rootStdio["root-b"]["pipe:[100]"]; !ok {
		t.Fatal("root-b identity was missing")
	}

	s.releaseRootStdio("root-a")
	if _, ok := s.rootStdio["root-a"]; ok {
		t.Fatal("root-a identities survived listener HUP")
	}
	if _, ok := s.rootStdio["root-b"]; !ok {
		t.Fatal("another root's identity was retired with root-a")
	}
}
