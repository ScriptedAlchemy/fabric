package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

const listenerHelperEnv = "FABRIC_SPAN_TEST_LISTENER_HELPER"

// TestTerminalListenerHelper runs inside a guest terminal when listenerHelperEnv is set. Each input line
// "listen ADDRESS [v6only]" opens an echoing listener and prints its port, and "close PORT" closes one.
func TestTerminalListenerHelper(t *testing.T) {
	if os.Getenv(listenerHelperEnv) == "" {
		return
	}
	open := make(map[string]net.Listener)
	lines := bufio.NewScanner(os.Stdin)
	for lines.Scan() {
		fields := strings.Fields(lines.Text())
		switch {
		case len(fields) >= 2 && fields[0] == "listen":
			listener, err := helperListen(fields[1], len(fields) == 3)
			if err != nil {
				fmt.Printf("error %v\n", err)
				continue
			}
			port := strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
			open[port] = listener
			go func() {
				for {
					conn, err := listener.Accept()
					if err != nil {
						return
					}
					go func() {
						io.Copy(conn, conn)
						conn.Close()
					}()
				}
			}()
			fmt.Printf("port %s\n", port)
		case len(fields) == 2 && fields[0] == "close":
			open[fields[1]].Close()
			fmt.Printf("closed %s\n", fields[1])
		}
	}
	os.Exit(0)
}

func helperListen(address string, v6only bool) (net.Listener, error) {
	config := net.ListenConfig{}
	// Go would open an IPv4 wildcard on "tcp" as a dual-stack IPv6 socket.
	network := "tcp4"
	if strings.HasPrefix(address, "[") {
		network = "tcp6"
		config.Control = func(_, _ string, raw syscall.RawConn) error {
			var err error
			raw.Control(func(fd uintptr) {
				only := 0
				if v6only {
					only = 1
				}
				err = syscall.SetsockoptInt(int(fd), syscall.IPPROTO_IPV6, syscall.IPV6_V6ONLY, only)
			})
			return err
		}
	} else if v6only {
		return nil, fmt.Errorf("v6only needs an IPv6 address")
	}
	return config.Listen(nil, network, address)
}

type listenerSession struct {
	*forwardHost
	t         *testing.T
	shell     *io.PipeWriter
	output    chan string
	announced chan string
	status    chan int
}

func startListenerSession(t *testing.T) *listenerSession {
	if _, err := os.Stat("/dev/ptmx"); os.IsNotExist(err) {
		t.Skip("needs devpts")
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(listenerHelperEnv, "1")
	input, send := io.Pipe()
	pty, terminalOut := io.Pipe()
	stderr, control := io.Pipe()
	forwardRecords, forwardControl := io.Pipe()
	s := &listenerSession{forwardHost: newForwardHost(t, send, forwardRecords), t: t, shell: send,
		output: make(chan string, 16), announced: make(chan string, 16), status: make(chan int, 1)}
	go func() {
		records := bufio.NewReader(stderr)
		for {
			line, err := records.ReadBytes('\n')
			if err != nil {
				close(s.announced)
				forwardControl.CloseWithError(err)
				return
			}
			if bytes.HasPrefix(line, []byte("\x1e{\"forward\":0,")) {
				s.announced <- string(line)
			} else if _, err := forwardControl.Write(line); err != nil {
				return
			}
		}
	}()
	go func() {
		code, err := terminal([]string{"--forward-auto", "24", "80", "xterm", "/bin/sh", "-c",
			"stty -echo; exec \"$0\" -test.run='^TestTerminalListenerHelper$'", self}, input, terminalOut, &terminalRecords{out: control}, nil)
		terminalOut.CloseWithError(err)
		control.Close()
		s.status <- code
	}()
	go func() {
		lines := bufio.NewScanner(pty)
		for lines.Scan() {
			s.output <- strings.TrimSpace(lines.Text())
		}
		close(s.output)
	}()
	return s
}

func (s *listenerSession) command(line string) string {
	s.t.Helper()
	s.frame(terminalBytes, []byte(line+"\n"))
	for reply := range s.output {
		// The terminal may echo a line that arrives before the shell turns echo off.
		if reply != "" && reply != line {
			return reply
		}
	}
	s.t.Fatalf("the helper ended after %q", line)
	return ""
}

func (s *listenerSession) listen(address string) uint16 {
	s.t.Helper()
	reply := s.command("listen " + address)
	port, err := strconv.ParseUint(strings.TrimPrefix(reply, "port "), 10, 16)
	if err != nil {
		s.t.Fatalf("listen %s replied %q", address, reply)
	}
	return uint16(port)
}

func (s *listenerSession) ports(want ...uint16) {
	s.t.Helper()
	data, _ := json.Marshal(slices.Sorted(slices.Values(want)))
	if len(want) == 0 {
		data = []byte("[]")
	}
	if line, want := <-s.announced, fmt.Sprintf("\x1e{\"forward\":0,\"kind\":11,\"ports\":%s}\n", data); line != want {
		s.t.Fatalf("announced %q, want %q", line, want)
	}
}

func (s *listenerSession) openAuto(id uint32, port uint16) {
	s.t.Helper()
	s.forward(terminalForwardOpenAuto, id, binary.BigEndian.AppendUint16(nil, port))
}

func (s *listenerSession) echo(id uint32, text string) {
	s.t.Helper()
	s.forward(terminalForwardData, id, []byte(text))
	var got []byte
	for credited := false; !credited || len(got) < len(text); {
		switch record := s.next(id); {
		case record.Kind == terminalForwardCredit && record.Credit == uint32(len(text)) && !credited:
			credited = true
		case record.Kind == terminalForwardData:
			got = append(got, record.Data...)
		default:
			s.t.Fatalf("forward %d sent %.80q", id, record.line)
		}
	}
	if string(got) != text {
		s.t.Fatalf("forward %d echoed %q, want %q", id, got, text)
	}
}

// probeIPv6 reports whether this host has IPv6 and whether the agent can read IPV6_V6ONLY from a socket another
// process holds. Docker's default seccomp profile refuses pidfd_getfd without CAP_SYS_PTRACE.
func probeIPv6(t *testing.T) (ipv6, inspectable bool) {
	loopback, err := helperListen("[::1]:0", false)
	if err != nil {
		return false, false
	}
	loopback.Close()
	listener, err := helperListen("[::]:0", false)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	file, err := listener.(*net.TCPListener).File()
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	return true, dualStack(socketHolder{pid: os.Getpid(), fd: int(file.Fd())})
}

func TestTerminalDiscoversSessionListeners(t *testing.T) {
	ipv6, inspectable := probeIPv6(t)
	unrelated, unrelatedPort := listenLoopback(t)
	s := startListenerSession(t)

	s.listen("127.0.0.2:0")
	refused := []uint16{unrelatedPort}
	if ipv6 {
		s.listen("[::1]:0")
		refused = append(refused, s.listen("[::]:0 v6only"))
	} else {
		t.Log("IPv6 is unavailable, so the IPv6 cases are not checked")
	}
	if os.Geteuid() == 0 {
		if reply := s.command("listen 127.0.0.1:1023"); reply != "port 1023" {
			t.Fatalf("privileged listen replied %q", reply)
		}
		refused = append(refused, 1023)
	}
	loopback := s.listen("127.0.0.1:0")
	s.ports(loopback)
	wildcard := s.listen("0.0.0.0:0")
	announced := []uint16{loopback, wildcard}
	s.ports(announced...)
	if ipv6 {
		dualStack := s.listen("[::]:0")
		if inspectable {
			announced = append(announced, dualStack)
			s.ports(announced...)
			s.openAuto(2, dualStack)
			s.echo(2, "pong")
		} else {
			// The agent cannot tell this socket from an IPv6-only one, so it leaves it out.
			t.Log("IPV6_V6ONLY cannot be read here, so a dual-stack listener is checked for refusal")
			refused = append(refused, dualStack)
			later := s.listen("127.0.0.1:0")
			announced = append(announced, later)
			s.ports(announced...)
		}
	}

	s.openAuto(1, loopback)
	s.echo(1, "ping")
	for i, port := range refused {
		id := uint32(10 + i)
		s.openAuto(id, port)
		s.expect(id, fmt.Sprintf("\x1e{\"forward\":%d,\"kind\":9}\n", id))
	}
	s.open(3, unrelatedPort)
	acceptLoopback(t, unrelated)

	if reply := s.command(fmt.Sprintf("close %d", loopback)); reply != fmt.Sprintf("closed %d", loopback) {
		t.Fatalf("close replied %q", reply)
	}
	announced = announced[1:]
	s.ports(announced...)
	// The host may still hold a port the session has given up, so the guest checks again before it dials.
	s.openAuto(4, loopback)
	s.expect(4, "\x1e{\"forward\":4,\"kind\":9}\n")
	for _, port := range announced {
		s.command(fmt.Sprintf("close %d", port))
	}
	s.ports()

	s.shell.Close()
	if code := <-s.status; code != 0 && code != 128+int(syscall.SIGHUP) {
		t.Fatalf("terminal exited %d", code)
	}
	for line := range s.announced {
		t.Fatalf("announced %q after the shell ended", line)
	}
}

func TestTerminalWithoutDiscovery(t *testing.T) {
	if _, err := os.Stat("/dev/ptmx"); os.IsNotExist(err) {
		t.Skip("needs devpts")
	}
	listener, port := listenLoopback(t)
	defer listener.Close()
	var records bytes.Buffer
	open := binary.BigEndian.AppendUint16(binary.BigEndian.AppendUint32([]byte{terminalForwardOpenAuto, 0, 0, 0, 6}, 1), port)
	code, err := terminal([]string{"24", "80", "xterm", "/bin/sh", "-c", "sleep 0.2"},
		bytes.NewReader(open), io.Discard, &terminalRecords{out: &records}, nil)
	if err == nil || !strings.Contains(err.Error(), "invalid terminal forward frame") || code != 1 {
		t.Fatalf("automatic open without discovery returned %d, %v", code, err)
	}
	if records.Len() != 0 {
		t.Fatalf("a terminal without discovery wrote %q", records.Bytes())
	}
}

func TestTruncatedListenerTable(t *testing.T) {
	path := t.TempDir() + "/tcp"
	row := "0: 0100007F:1389 00000000:0000 0A 0 0 0 0 0 57\n"
	for _, count := range []int{listenerLineLimit, listenerLineLimit + 1} {
		if err := os.WriteFile(path, []byte("header\n"+strings.Repeat(row, count)), 0600); err != nil {
			t.Fatal(err)
		}
		complete := readLoopbackListeners(path, 5001, make(map[uint16][]loopbackListener))
		if complete != (count == listenerLineLimit) {
			t.Fatalf("listener count %d, complete %t", count, complete)
		}
	}
}
