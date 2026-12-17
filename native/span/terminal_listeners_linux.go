package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"os"
	"slices"
	"strconv"
	"strings"
	"syscall"
)

const (
	terminalPortLimit    = 32
	listenerUnprivileged = 1024
	listenerLineLimit    = 4096
	listenerProcessLimit = 4096
	listenerFDLimit      = 4096
	tcpListenState       = "0A"
	tcpProcLocalAddress  = 1
	tcpProcState         = 3
	tcpProcInode         = 9
)

type loopbackListener struct {
	inode uint64
	// An IPv6 wildcard reaches IPv4 only when its socket is not IPV6_V6ONLY.
	wildcard6 bool
}

type socketHolder struct{ pid, fd int }

// sessionListenerPorts returns the sorted unprivileged ports whose every
// listener reachable on 127.0.0.1 is held by a process in the session. When
// port is nonzero, only that port is considered.
func sessionListenerPorts(session int, port uint16) []uint16 {
	listeners := make(map[uint16][]loopbackListener)
	if !readLoopbackListeners("/proc/net/tcp", port, listeners) || !readLoopbackListeners("/proc/net/tcp6", port, listeners) {
		return nil
	}
	if len(listeners) == 0 {
		return nil
	}
	inodes := make(map[uint64]bool)
	for _, entries := range listeners {
		for _, l := range entries {
			inodes[l.inode] = true
		}
	}
	holders := sessionSockets(session, inodes)
	var ports []uint16
	for p, entries := range listeners {
		if sessionOwns(entries, holders) {
			ports = append(ports, p)
		}
	}
	slices.Sort(ports)
	return ports[:min(len(ports), terminalPortLimit)]
}

func sessionOwns(entries []loopbackListener, holders map[uint64]socketHolder) bool {
	reachable := false
	for _, l := range entries {
		holder, held := holders[l.inode]
		switch {
		case !held:
			return false
		case !l.wildcard6 || dualStack(holder):
			reachable = true
		}
	}
	return reachable
}

func readLoopbackListeners(path string, only uint16, listeners map[uint16][]loopbackListener) bool {
	file, err := os.Open(path)
	if err != nil {
		return os.IsNotExist(err) && path == "/proc/net/tcp6"
	}
	defer file.Close()
	lines := bufio.NewScanner(file)
	lines.Scan()
	count := 0
	for lines.Scan() {
		fields := strings.Fields(lines.Text())
		if len(fields) <= tcpProcInode {
			return false
		}
		// Linux lists listening sockets before established sockets in /proc/net/tcp{,6}.
		if fields[tcpProcState] != tcpListenState {
			break
		}
		count++
		if count > listenerLineLimit {
			return false
		}
		address, portHex, ok := strings.Cut(fields[tcpProcLocalAddress], ":")
		port, err := strconv.ParseUint(portHex, 16, 16)
		inode, inodeErr := strconv.ParseUint(fields[tcpProcInode], 10, 64)
		if !ok || err != nil || inodeErr != nil || inode == 0 || port < listenerUnprivileged || (only != 0 && uint16(port) != only) {
			continue
		}
		ip, err := procAddress(address)
		if err != nil {
			continue
		}
		var l loopbackListener
		switch {
		case len(ip) == 16 && bytes.Equal(ip, make([]byte, 16)):
			l = loopbackListener{inode: inode, wildcard6: true}
		case reachesLoopback4(ip):
			l = loopbackListener{inode: inode}
		default:
			continue
		}
		listeners[uint16(port)] = append(listeners[uint16(port)], l)
	}
	return lines.Err() == nil
}

// procAddress decodes an address that the kernel prints as 32-bit words in host order.
func procAddress(text string) ([]byte, error) {
	words, err := hex.DecodeString(text)
	if err != nil || (len(words) != 4 && len(words) != 16) {
		return nil, syscall.EINVAL
	}
	ip := make([]byte, len(words))
	for i := 0; i < len(words); i += 4 {
		binary.NativeEndian.PutUint32(ip[i:], binary.BigEndian.Uint32(words[i:]))
	}
	return ip, nil
}

func reachesLoopback4(ip []byte) bool {
	if len(ip) == 16 {
		mapped := [12]byte{10: 0xff, 11: 0xff}
		if !bytes.Equal(ip[:12], mapped[:]) {
			return false
		}
		ip = ip[12:]
	}
	return bytes.Equal(ip, []byte{127, 0, 0, 1}) || bytes.Equal(ip, []byte{0, 0, 0, 0})
}

func sessionSockets(session int, inodes map[uint64]bool) map[uint64]socketHolder {
	holders := make(map[uint64]socketHolder)
	proc, err := os.Open("/proc")
	if err != nil {
		return holders
	}
	names, _ := proc.Readdirnames(listenerProcessLimit)
	proc.Close()
	for _, name := range names {
		pid, err := strconv.Atoi(name)
		if err != nil || processSession(pid) != session {
			continue
		}
		dir, err := os.Open("/proc/" + name + "/fd")
		if err != nil {
			continue
		}
		fds, _ := dir.Readdirnames(listenerFDLimit)
		dir.Close()
		for _, fdName := range fds {
			target, err := os.Readlink("/proc/" + name + "/fd/" + fdName)
			inodeText, ok := strings.CutPrefix(target, "socket:[")
			if err != nil || !ok {
				continue
			}
			inode, err := strconv.ParseUint(strings.TrimSuffix(inodeText, "]"), 10, 64)
			fd, fdErr := strconv.Atoi(fdName)
			if err == nil && fdErr == nil && inodes[inode] {
				holders[inode] = socketHolder{pid: pid, fd: fd}
			}
		}
	}
	return holders
}

func processSession(pid int) int {
	stat, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return -1
	}
	// The command name may hold spaces and parentheses, so fields start after the last ')'.
	end := bytes.LastIndexByte(stat, ')')
	if end < 0 {
		return -1
	}
	fields := strings.Fields(string(stat[end+1:]))
	if len(fields) < 4 {
		return -1
	}
	session, err := strconv.Atoi(fields[3])
	if err != nil {
		return -1
	}
	return session
}

// dualStack reports whether the holder's IPv6 socket also accepts IPv4. A
// socket the agent cannot inspect counts as IPv6 only.
func dualStack(h socketHolder) bool {
	pidfd, err := pidfdOpen(h.pid, 0)
	if err != nil {
		return false
	}
	defer syscall.Close(pidfd)
	fd, _, errno := syscall.RawSyscall(sysPidfdGetfd, uintptr(pidfd), uintptr(h.fd), 0)
	if errno != 0 {
		return false
	}
	defer syscall.Close(int(fd))
	only, err := syscall.GetsockoptInt(int(fd), syscall.IPPROTO_IPV6, syscall.IPV6_V6ONLY)
	return err == nil && only == 0
}
