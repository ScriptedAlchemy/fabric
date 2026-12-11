package main

import (
	"container/list"
	"strconv"
	"syscall"
	"testing"
)

func TestCgroupExitRetiresOnlyCompletedLeaves(t *testing.T) {
	for _, count := range []int{10, 100, 1000} {
		t.Run(strconv.Itoa(count), func(t *testing.T) {
			g := &rootGroup{dir: "/root", placed: map[string]*list.Element{}}
			attempts := map[string]int{}
			c := &cgroups{roots: map[string]*rootGroup{"command": g}, remove: func(dir string) error {
				attempts[dir]++
				return nil
			}}
			for i := range count {
				g.placed[strconv.Itoa(i)] = nil
			}
			for i := range count {
				leaf := strconv.Itoa(i)
				c.exited("command", leaf)
				if len(g.placed) != count-i-1 || attempts[leaf] != 1 || len(attempts) > i+2 {
					t.Fatalf("exit %d: remaining=%d attempts=%v", i, len(g.placed), attempts)
				}
			}
			for _, n := range attempts {
				if n != 1 {
					t.Fatal("removal retried a leaf without descendants")
				}
			}
			if len(attempts) != count+1 || len(c.roots) != 0 {
				t.Fatal("expected one removal per leaf and one for the root")
			}
		})
	}
}

func TestCgroupDeferredLeavesReapWithoutSiblingExits(t *testing.T) {
	g := &rootGroup{dir: "/root", placed: map[string]*list.Element{"a": nil, "b": nil}}
	live := map[string]bool{"a": true, "b": true}
	attempts := map[string]int{}
	c := &cgroups{roots: map[string]*rootGroup{"command": g}, remove: func(dir string) error {
		attempts[dir]++
		if live[dir] {
			return syscall.EBUSY
		}
		return nil
	}}
	c.exited("command", "a")
	c.exited("command", "b")
	if attempts["a"] != 1 || attempts["b"] != 1 || c.pending.Len() != 2 {
		t.Fatal("a sibling exit must not retry an orphan leaf")
	}
	delete(live, "b")
	c.reapBatch(1)
	if attempts["a"] != 2 || attempts["b"] != 1 {
		t.Fatal("the reap batch did not honor its limit")
	}
	c.reapBatch(1)
	if _, present := g.placed["b"]; present || c.roots["command"] != g || attempts[g.dir] != 0 {
		t.Fatal("the empty leaf must retire without removing the live command cgroup")
	}
	delete(live, "a")
	c.reapBatch(1)
	if c.pending.Len() != 0 || len(c.roots) != 0 || attempts[g.dir] != 1 {
		t.Fatal("expected last orphan and root to retire")
	}
}

func TestCgroupRemovalDoesNotHoldMemberRoutingLock(t *testing.T) {
	entered, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	g := &rootGroup{dir: "/root", placed: map[string]*list.Element{"leaf": nil}}
	m := &member{cg: &cgroups{roots: map[string]*rootGroup{"command": g}, remove: func(dir string) error {
		if dir == "leaf" {
			close(entered)
			<-release
		}
		return nil
	}}}
	go func() {
		defer close(done)
		m.discardCgroup(Spawn{Root: "command"}, "leaf")
	}()
	defer func() { close(release); <-done }()
	<-entered
	if !m.mu.TryLock() {
		t.Fatal("cgroup removal holds the routing lock")
	}
	m.mu.Unlock()
	m.handle(Capacity{Remote: 3})
	if m.capacity != 3 {
		t.Fatal("control frame did not reach the member during cgroup removal")
	}
}
