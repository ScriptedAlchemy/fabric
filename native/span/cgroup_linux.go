package main

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

// cgroups gives each command a member runs a cgroup of its own, so that ending the command ends every process it
// started, including those that left its process group or session. On the origin a root command runs in its root's
// cgroup. On another member each root has a cgroup, and each process placed there for it one inside that. Without
// cgroup v2, or the right to make a cgroup, ending a command signals its process group only.
type cgroups struct {
	base  string
	next  int
	roots map[string]*rootGroup
}

// rootGroup is the cgroup of one root on this member and the placed processes' cgroups inside it.
type rootGroup struct {
	dir    string
	placed map[string]bool // each placed process's cgroup, true while the process runs
}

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
	return &cgroups{base: base, roots: map[string]*rootGroup{}}
}

// root returns the cgroup of a root, made on first use. The caller holds m.mu.
func (c *cgroups) root(id string) (*rootGroup, error) {
	if g, ok := c.roots[id]; ok {
		return g, nil
	}
	c.next++
	g := &rootGroup{dir: filepath.Join(c.base, "r"+strconv.Itoa(c.next)), placed: map[string]bool{}}
	if err := os.Mkdir(g.dir, 0o755); err != nil {
		return nil, err
	}
	c.roots[id] = g
	return g, nil
}

// place makes a cgroup inside the root's for one process placed here. The caller holds m.mu.
func (c *cgroups) place(root string) (string, error) {
	g, err := c.root(root)
	if err != nil {
		return "", err
	}
	c.next++
	dir := filepath.Join(g.dir, "p"+strconv.Itoa(c.next))
	if err := os.Mkdir(dir, 0o755); err != nil {
		return "", err
	}
	g.placed[dir] = true
	return dir, nil
}

// exited records that the process in dir has exited and removes the root's cgroups that hold no process. A cgroup
// that still holds one, such as a daemon the command left running, stays until it empties or the member stops. The
// root is forgotten once its own cgroup is gone. The caller holds m.mu.
func (c *cgroups) exited(root, dir string) {
	g, ok := c.roots[root]
	if !ok {
		return
	}
	if _, ok := g.placed[dir]; ok {
		g.placed[dir] = false
	}
	for d, running := range g.placed {
		if !running && syscall.Rmdir(d) == nil {
			delete(g.placed, d)
		}
	}
	if len(g.placed) == 0 && syscall.Rmdir(g.dir) == nil {
		delete(c.roots, root)
	}
}

// end kills every process of a root on this member and reports whether there was a cgroup to kill. The caller holds
// m.mu.
func (c *cgroups) end(root string) bool {
	g, ok := c.roots[root]
	return ok && killCgroup(g.dir) == nil
}

// close kills what is left, waits until it has exited and removes the member's cgroups.
func (c *cgroups) close() {
	killCgroup(c.base)
	waitEmpty(c.base)
	for id, g := range c.roots {
		for d := range g.placed {
			g.placed[d] = false
		}
		c.exited(id, "")
	}
	syscall.Rmdir(c.base)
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
