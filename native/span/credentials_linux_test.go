package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

func TestPlacementCredentialsPreserveGroupsThroughWireLimit(t *testing.T) {
	for _, count := range []int{63, 64, 65} {
		t.Run(strconv.Itoa(count), func(t *testing.T) {
			groups := make([]uint32, count)
			var status strings.Builder
			status.WriteString("Uid:\t1 2 3 4\nGid:\t5 6 7 8\nUmask:\t0027\nGroups:")
			for i := range groups {
				groups[i] = uint32(100 + i)
				fmt.Fprintf(&status, " %d", groups[i])
			}
			c, err := credentialsFromStatus([]byte(status.String()))
			if count > 64 {
				if !errors.Is(err, errCredentialWireLimit) || c.hasCredentials() {
					t.Fatalf("unrepresentable groups must leave the exec local, got %+v, %v", c, err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			c.ID, c.Root, c.Path, c.Cwd, c.Stdin = wireProcessID, wireOtherID, "/bin/true", "/", StdinNull
			c.Argv, c.Env = []string{c.Path}, []string{}
			got, err := Decode(Encode(c))
			if err != nil || !reflect.DeepEqual(got, c) {
				t.Fatalf("credentials did not survive the wire: got %+v, %v", got, err)
			}
			if *c.UID != 2 || *c.GID != 6 || *c.Umask != 0o27 || !reflect.DeepEqual(*c.Groups, groups) {
				t.Fatalf("credential values changed: %+v", c)
			}
		})
	}
}

// TestMain lets startAs run this test binary in its __start role.
func TestMain(m *testing.M) {
	if filepath.Base(os.Args[0]) == "fabric" {
		os.Exit(runDevTerminalClient(os.Args[1:]))
	}
	if len(os.Args) > 1 && os.Args[1] == "__start" {
		os.Exit(runStart())
	}
	if len(os.Args) > 2 && os.Args[1] == "__socket-stdin" {
		os.Exit(socketStdinChild(os.Args[2]))
	}
	if len(os.Args) > 2 && os.Args[1] == "__filtered-shell" {
		os.Exit(filteredShell(os.Args[2]))
	}
	os.Exit(m.Run())
}

func TestCallerCredentialsReadsTheTask(t *testing.T) {
	old := syscall.Umask(0o27)
	defer syscall.Umask(old)
	c, err := callerCredentials(syscall.Gettid())
	if err != nil {
		t.Fatal(err)
	}
	groups, _ := syscall.Getgroups()
	if int(*c.UID) != os.Geteuid() || int(*c.GID) != os.Getegid() || len(*c.Groups) != len(groups) || *c.Umask != 0o27 {
		t.Errorf("got uid %d gid %d groups %v umask %o", *c.UID, *c.GID, *c.Groups, *c.Umask)
	}
	var nofile syscall.Rlimit
	syscall.Getrlimit(syscall.RLIMIT_NOFILE, &nofile)
	if len(c.Rlimits) != rlimResources || c.Rlimits[syscall.RLIMIT_NOFILE].Soft == nil || *c.Rlimits[syscall.RLIMIT_NOFILE].Soft != nofile.Cur {
		t.Errorf("got rlimits %+v, want NOFILE soft %d", c.Rlimits, nofile.Cur)
	}
}

func TestStartAsAppliesUmaskAndLimits(t *testing.T) {
	r, w, _ := os.Pipe()
	defer r.Close()
	devnull, _ := os.Open(os.DevNull)
	defer devnull.Close()
	s := Spawn{ID: wireProcessID, Root: wireOtherID, Argv: []string{"sh", "-c", "umask; ulimit -n; id -u"}, Env: []string{"PATH=/usr/bin:/bin"}, Cwd: "/",
		Stdin: StdinNull,
		UID:   ptrTo(uint32(os.Geteuid())), Umask: ptrTo(0o27), Rlimits: []Rlimit{{Resource: syscall.RLIMIT_NOFILE, Soft: ptrTo[uint64](123), Hard: ptrTo[uint64](123)}}}
	process, err := startAs("/bin/sh", s, []*os.File{devnull, w, w}, &syscall.SysProcAttr{Setpgid: true}, nil)
	w.Close()
	if err != nil {
		t.Fatal(err)
	}
	out, _ := io.ReadAll(r)
	process.Wait()
	got := strings.Fields(string(out))
	if len(got) != 3 || !strings.HasSuffix(got[0], "027") || got[1] != "123" || got[2] != strconv.Itoa(os.Geteuid()) {
		t.Errorf("got %q, want umask 027, 123 descriptors and uid %d", out, os.Geteuid())
	}
	if _, err := startAs("/nonexistent", s, []*os.File{devnull, devnull, devnull}, &syscall.SysProcAttr{Setpgid: true}, nil); !strings.Contains(err.Error(), "no such file") {
		t.Errorf("a missing program: %v", err)
	}
}
