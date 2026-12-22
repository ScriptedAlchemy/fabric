package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"
)

// account is the user a span's root command runs as.
type account struct {
	cred *syscall.Credential // nil runs as the member's own user
	home string
}

func (a account) owner() (uid, gid int) {
	if a.cred == nil {
		return os.Getuid(), os.Getgid()
	}
	return int(a.cred.Uid), int(a.cred.Gid)
}

// lookupUser resolves NAME, UID, NAME:GID or UID:GID in the root's /etc/passwd, as the native agent resolves a job's
// user. An empty spec is the member's own user.
func lookupUser(spec string) (account, error) {
	passwd, _ := os.ReadFile("/etc/passwd")
	return lookupUserIn(string(passwd), spec)
}

func lookupUserIn(passwd, spec string) (account, error) {
	parse := func(text string) (uint32, bool) {
		value, err := strconv.ParseUint(text, 10, 32)
		return uint32(value), err == nil
	}
	name, group, hasGroup := strings.Cut(spec, ":")
	uid, numeric := parse(name)
	if spec == "" {
		uid, numeric = uint32(os.Getuid()), true
	}
	gid, home, found := uid, "/", false
	for _, line := range strings.Split(passwd, "\n") {
		fields := strings.Split(line, ":")
		if len(fields) < 6 {
			continue
		}
		entryUID, okUID := parse(fields[2])
		entryGID, okGID := parse(fields[3])
		if okUID && okGID && ((numeric && entryUID == uid) || (!numeric && fields[0] == name)) {
			uid, gid, home, found = entryUID, entryGID, fields[5], true
			break
		}
	}
	if !found && !numeric {
		return account{}, fmt.Errorf("the root has no user %q", name)
	}
	if hasGroup {
		var ok bool
		if gid, ok = parse(group); !ok {
			return account{}, fmt.Errorf("group %q must be a numeric gid", group)
		}
	}
	if spec == "" {
		return account{home: home}, nil
	}
	return account{cred: &syscall.Credential{Uid: uid, Gid: gid, Groups: []uint32{gid}}, home: home}, nil
}
