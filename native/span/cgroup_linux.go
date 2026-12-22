package main

import (
	"container/list"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

// cgroups gives each command a member runs a cgroup of its own, so that ending the command ends every process it
// started, including those that left its process group or session. On the origin a root command runs in its root's
// cgroup. On another member each root has a cgroup, and each process placed there for it one inside that. Without
// cgroup v2, or the right to make a cgroup, ending a command signals its process group only.
type cgroups struct {
	base    string
	mu      sync.Mutex
	next    int
	roots   map[string]*rootGroup
	pending list.List
	remove  func(string) error
	stop    chan struct{}
	done    chan struct{}
}

// rootGroup is the cgroup of one root on this member and the placed processes' cgroups inside it.
type rootGroup struct {
	dir    string
	placed map[string]*list.Element // nil for running leaves; deferred removals point into pending
	reap   *list.Element            // deferred removal of this root, not its leaves
}

type cgroupRemoval struct{ root, dir string }

// newCgroups makes the member's own cgroup inside the one it runs in. It returns nil when it cannot.
func newCgroups() *cgroups {
	self, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		return nil
	}
	own, ok := strings.CutPrefix(strings.TrimSpace(string(self)), "0::")
	if !ok {
		return nil
	}
	base := filepath.Join("/sys/fs/cgroup", own, "fabric-span-"+strconv.Itoa(os.Getpid()))
	if os.Mkdir(base, 0o755) != nil {
		return nil
	}
	// The kernel refuses this where the parent itself has processes, except at the top. Jobs then run without limits.
	delegateLimits(filepath.Dir(base))
	delegateLimits(base)
	reserveThreads(base)
	c := &cgroups{base: base, roots: map[string]*rootGroup{}, remove: syscall.Rmdir,
		stop: make(chan struct{}), done: make(chan struct{})}
	go c.reap()
	return c
}

// delegateLimits lets the cgroups inside dir limit memory, processes and, where the kernel has it, processor time, or changes
// nothing. It asks for all at once: where dir has processes the kernel refuses memory but accepts pids or cpu alone, and
// then no process can start in the cgroups inside.
func delegateLimits(dir string) {
	limits := "+memory +pids"
	if available, err := os.ReadFile(filepath.Join(dir, "cgroup.controllers")); err == nil && slices.Contains(strings.Fields(string(available)), "cpu") {
		limits += " +cpu"
	}
	os.WriteFile(filepath.Join(dir, "cgroup.subtree_control"), []byte(limits), 0)
}

// reserveThreads keeps the member itself able to start threads: everything its commands start together stays this far
// below what the guest's kernel allows. Each command may have thousands, and the member dies when it can start none.
// Every thread takes a number in this PID namespace too, and a guest with plenty of memory runs out of those first.
func reserveThreads(base string) {
	all := 0
	for _, limit := range []string{"/proc/sys/kernel/threads-max", "/proc/sys/kernel/pid_max"} {
		text, err := os.ReadFile(limit)
		if err != nil {
			continue
		}
		if n, err := strconv.Atoi(strings.TrimSpace(string(text))); err == nil && (all == 0 || n < all) {
			all = n
		}
	}
	if all > 0 {
		os.WriteFile(filepath.Join(base, "pids.max"), []byte(strconv.Itoa(all-max(1024, all/8))), 0)
	}
}

// root returns the cgroup of a root, made on first use. The caller holds c.mu.
func (c *cgroups) root(id string) (*rootGroup, error) {
	if g, ok := c.roots[id]; ok {
		return g, nil
	}
	c.next++
	g := &rootGroup{dir: filepath.Join(c.base, "r"+strconv.Itoa(c.next)), placed: map[string]*list.Element{}}
	if err := os.Mkdir(g.dir, 0o755); err != nil {
		return nil, err
	}
	c.roots[id] = g
	return g, nil
}

// place makes a cgroup inside the root's for one process placed here. The caller holds c.mu.
func (c *cgroups) place(root string) (string, error) {
	g, err := c.root(root)
	if err != nil {
		return "", err
	}
	if len(g.placed) == 0 {
		delegateLimits(g.dir)
	}
	c.next++
	dir := filepath.Join(g.dir, "p"+strconv.Itoa(c.next))
	if err := os.Mkdir(dir, 0o755); err != nil {
		c.retireRoot(root, g)
		return "", err
	}
	g.placed[dir] = nil
	return dir, nil
}

// pin creates and opens the process's cgroup under the cgroup lock, separate from the member's routing lock.
func (c *cgroups) pin(s Spawn) (string, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	root := rootOf(s)
	var dir string
	if s.Supervise {
		g, err := c.root(root)
		if err != nil {
			return "", -1
		}
		dir = g.dir
	} else {
		var err error
		dir, err = c.place(root)
		if err != nil {
			return "", -1
		}
	}
	fd, err := openCgroup(dir)
	if err != nil {
		c.retire(root, dir)
		return "", -1
	}
	return dir, fd
}

// exited only tries the completed leaf. A leaf containing a daemon must remain available for root cancellation.
func (c *cgroups) exited(root, dir string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.retire(root, dir)
}

func (c *cgroups) retire(root, dir string) {
	g, ok := c.roots[root]
	if !ok {
		return
	}
	if dir != g.dir {
		if prior, ok := g.placed[dir]; !ok || prior != nil {
			return
		}
		if c.remove(dir) != nil {
			g.placed[dir] = c.pending.PushBack(cgroupRemoval{root, dir})
			return
		}
		delete(g.placed, dir)
	}
	c.retireRoot(root, g)
}

func (c *cgroups) retireRoot(root string, g *rootGroup) {
	if len(g.placed) != 0 || g.reap != nil {
		return
	}
	if c.remove(g.dir) == nil {
		delete(c.roots, root)
	} else {
		g.reap = c.pending.PushBack(cgroupRemoval{root, g.dir})
	}
}

// reapBatch retries a bounded number of orphan leaves and roots in FIFO order. A daemon with a
// long lifetime goes to the back so it doesn't prevent other deferred cgroups from being reclaimed.
func (c *cgroups) reapBatch(limit int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for n := min(limit, c.pending.Len()); n > 0; n-- {
		entry := c.pending.Front()
		item := c.pending.Remove(entry).(cgroupRemoval)
		g := c.roots[item.root]
		if item.dir == g.dir {
			g.reap = nil
			c.retireRoot(item.root, g)
		} else {
			g.placed[item.dir] = nil
			c.retire(item.root, item.dir)
		}
	}
}

func (c *cgroups) reap() {
	defer close(c.done)
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-c.stop:
			return
		case <-tick.C:
			c.reapBatch(32)
		}
	}
}

// end kills every process of a root on this member and reports whether there was a cgroup to kill.
func (c *cgroups) end(root string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	g, ok := c.roots[root]
	return ok && killCgroup(g.dir) == nil
}

// close kills what is left, waits until it has exited and removes the member's cgroups.
func (c *cgroups) close() {
	close(c.stop)
	<-c.done
	killCgroup(c.base)
	waitEmpty(c.base)
	for _, g := range c.roots {
		for d := range g.placed {
			c.remove(d)
		}
		c.remove(g.dir)
	}
	c.remove(c.base)
}

func openCgroup(dir string) (int, error) {
	return syscall.Open(dir, syscall.O_DIRECTORY|syscall.O_RDONLY|syscall.O_CLOEXEC, 0)
}

// killCgroup ends every process in dir and in the cgroups inside it, those forked meanwhile included.
func killCgroup(dir string) error {
	return os.WriteFile(filepath.Join(dir, "cgroup.kill"), []byte("1"), 0)
}

// waitEmpty returns once no process is left in dir or the cgroups inside it. The kernel signals a change of
// cgroup.events as an exceptional condition on the open file.
func waitEmpty(dir string) {
	f, err := os.Open(filepath.Join(dir, "cgroup.events"))
	if err != nil {
		return
	}
	defer f.Close()
	buf := make([]byte, 256)
	pfd := struct {
		fd             int32
		events, revent int16
	}{int32(f.Fd()), 0x2, 0} // POLLPRI
	for {
		n, err := f.ReadAt(buf, 0)
		if n == 0 && err != nil || strings.Contains(string(buf[:n]), "populated 0") {
			return
		}
		if _, _, e := syscall.Syscall6(syscall.SYS_PPOLL, uintptr(unsafe.Pointer(&pfd)), 1, 0, 0, 0, 0); e != 0 && e != syscall.EINTR {
			return
		}
	}
}
