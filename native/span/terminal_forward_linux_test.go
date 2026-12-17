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
	"testing"
)

const forwardRecordPrefix = "\x1e{\"forward\":"

type forwardRecord struct {
	terminalForwardRecord
	line string
}

type forwardHost struct {
	t          *testing.T
	send       *io.PipeWriter
	lines      chan []byte
	backlog    map[uint32][]forwardRecord
	fragmented bool
}

func newForwardHost(t *testing.T, send *io.PipeWriter, stderr *io.PipeReader) *forwardHost {
	lines, stop := make(chan []byte), make(chan struct{})
	t.Cleanup(func() {
		close(stop)
		send.Close()
		stderr.Close()
	})
	go func() {
		defer close(lines)
		reader := bufio.NewReader(stderr)
		for {
			line, err := reader.ReadBytes('\n')
			if err != nil {
				return
			}
			select {
			case lines <- line:
			case <-stop:
				return
			}
		}
	}()
	return &forwardHost{t: t, send: send, lines: lines, backlog: make(map[uint32][]forwardRecord)}
}

func startForwardHost(t *testing.T, master *os.File) *forwardHost {
	input, send := io.Pipe()
	stderr, out := io.Pipe()
	forwards := newTerminalForwards(&terminalRecords{out: out})
	go func() {
		err := terminalInput(input, master, nil, forwards)
		forwards.close()
		out.CloseWithError(fmt.Errorf("terminal input ended: %w", err))
	}()
	return newForwardHost(t, send, stderr)
}

func (h *forwardHost) frame(kind byte, payload ...[]byte) {
	h.t.Helper()
	body := bytes.Join(payload, nil)
	frame := append(binary.BigEndian.AppendUint32([]byte{kind}, uint32(len(body))), body...)
	step := len(frame)
	if h.fragmented {
		step = 1
	}
	for chunk := range slices.Chunk(frame, step) {
		if _, err := h.send.Write(chunk); err != nil {
			h.t.Fatal(err)
		}
	}
}

func (h *forwardHost) forward(kind byte, id uint32, body []byte) {
	h.t.Helper()
	h.frame(kind, binary.BigEndian.AppendUint32(nil, id), body)
}

func (h *forwardHost) open(id uint32, port uint16) {
	h.t.Helper()
	h.forward(terminalForwardOpen, id, binary.BigEndian.AppendUint16(nil, port))
}

func (h *forwardHost) credit(id uint32, bytes int) {
	h.t.Helper()
	h.forward(terminalForwardCredit, id, binary.BigEndian.AppendUint32(nil, uint32(bytes)))
}

func (h *forwardHost) line() []byte {
	h.t.Helper()
	line, ok := <-h.lines
	if !ok {
		h.t.Fatal("the agent's records ended")
	}
	if len(line) > terminalFrameLimit || line[0] != devTerminalRS {
		h.t.Fatalf("invalid record of %d bytes: %.80q", len(line), line)
	}
	return line
}

func (h *forwardHost) decode(line []byte) forwardRecord {
	h.t.Helper()
	record := forwardRecord{line: string(line)}
	decoder := json.NewDecoder(bytes.NewReader(line[1:]))
	decoder.DisallowUnknownFields()
	if !bytes.HasPrefix(line, []byte(forwardRecordPrefix)) || decoder.Decode(&record.terminalForwardRecord) != nil || len(record.Data) > terminalForwardChunk {
		h.t.Fatalf("invalid forward record %.80q", line)
	}
	return record
}

func (h *forwardHost) next(id uint32) forwardRecord {
	h.t.Helper()
	for len(h.backlog[id]) == 0 {
		record := h.decode(h.line())
		h.backlog[record.Forward] = append(h.backlog[record.Forward], record)
	}
	record := h.backlog[id][0]
	h.backlog[id] = h.backlog[id][1:]
	return record
}

func (h *forwardHost) expect(id uint32, line string) {
	h.t.Helper()
	if record := h.next(id); record.line != line {
		h.t.Fatalf("forward %d sent %.80q, want %q", id, record.line, line)
	}
}

func (h *forwardHost) data(id uint32, n int) []byte {
	h.t.Helper()
	var data []byte
	for len(data) < n {
		record := h.next(id)
		if record.Kind != terminalForwardData || len(record.Data) == 0 || len(data)+len(record.Data) > n {
			h.t.Fatalf("forward %d sent %.80q after %d of %d bytes", id, record.line, len(data), n)
		}
		data = append(data, record.Data...)
	}
	return data
}

func (h *forwardHost) idle() {
	h.t.Helper()
	for id, records := range h.backlog {
		if len(records) != 0 {
			h.t.Fatalf("forward %d also sent %.80q", id, records[0].line)
		}
	}
}

func listenLoopback(t *testing.T) (*net.TCPListener, uint16) {
	t.Helper()
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	return listener, uint16(listener.Addr().(*net.TCPAddr).Port)
}

func acceptLoopback(t *testing.T, listener *net.TCPListener) *net.TCPConn {
	t.Helper()
	conn, err := listener.AcceptTCP()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	return conn
}

func receive(t *testing.T, conn *net.TCPConn, want string) {
	t.Helper()
	got := make([]byte, len(want))
	if _, err := io.ReadFull(conn, got); err != nil || string(got) != want {
		t.Fatalf("guest socket received %q, %v, want %q", got, err, want)
	}
}

func receiveEOF(t *testing.T, conn *net.TCPConn) {
	t.Helper()
	if rest, err := io.ReadAll(conn); err != nil || len(rest) != 0 {
		t.Fatalf("guest socket received %q, %v, want EOF", rest, err)
	}
}

func receiveReset(t *testing.T, conn *net.TCPConn) int64 {
	t.Helper()
	n, err := io.Copy(io.Discard, conn)
	if err == nil {
		t.Fatalf("guest socket closed cleanly after %d bytes, want a reset", n)
	}
	return n
}

func forwardPattern(offset, n int) []byte {
	data := make([]byte, n)
	for i := range data {
		data[i] = byte((offset + i) * 31 >> 3)
	}
	return data
}

func TestTerminalForward(t *testing.T) {
	h := startForwardHost(t, nil)
	listener, port := listenLoopback(t)

	h.fragmented = true
	h.open(7, port)
	guest := acceptLoopback(t, listener)
	if peer := guest.RemoteAddr().(*net.TCPAddr); !peer.IP.Equal(net.IPv4(127, 0, 0, 1)) {
		t.Fatalf("forward dialled from %v", peer)
	}
	h.forward(terminalForwardData, 7, []byte("ping"))
	h.fragmented = false
	receive(t, guest, "ping")
	h.expect(7, "\x1e{\"forward\":7,\"kind\":10,\"credit\":4}\n")
	if _, err := guest.Write([]byte("pong")); err != nil {
		t.Fatal(err)
	}
	h.expect(7, "\x1e{\"forward\":7,\"kind\":7,\"data\":\"cG9uZw==\"}\n")

	h.forward(terminalForwardFIN, 7, nil)
	receiveEOF(t, guest)
	if _, err := guest.Write([]byte("late")); err != nil {
		t.Fatal(err)
	}
	if got := h.data(7, 4); string(got) != "late" {
		t.Fatalf("received %q after the host's FIN", got)
	}
	guest.Close()
	h.expect(7, "\x1e{\"forward\":7,\"kind\":8}\n")

	h.open(8, port)
	guest = acceptLoopback(t, listener)
	if err := guest.CloseWrite(); err != nil {
		t.Fatal(err)
	}
	h.expect(8, "\x1e{\"forward\":8,\"kind\":8}\n")
	h.forward(terminalForwardData, 8, []byte("more"))
	receive(t, guest, "more")
	h.expect(8, "\x1e{\"forward\":8,\"kind\":10,\"credit\":4}\n")
	h.forward(terminalForwardFIN, 8, nil)
	receiveEOF(t, guest)

	h.forward(terminalForwardData, 7, []byte("stale"))
	h.credit(8, 1)
	h.forward(terminalForwardFIN, 8, nil)
	h.forward(terminalForwardReset, 7, nil)
	h.open(9, port)
	guest = acceptLoopback(t, listener)
	guest.Close()
	h.expect(9, "\x1e{\"forward\":9,\"kind\":8}\n")
	h.idle()
}

func TestTerminalForwardWaitsForHostCredit(t *testing.T) {
	h := startForwardHost(t, nil)
	listener, port := listenLoopback(t)
	h.open(1, port)
	guest := acceptLoopback(t, listener)
	want := forwardPattern(0, 200_000)
	go func() {
		guest.Write(want)
		guest.CloseWrite()
	}()

	got := h.data(1, terminalForwardWindow)

	h.credit(1, 1)
	got = append(got, h.data(1, 1)...)

	h.credit(1, terminalForwardWindow)
	for window := terminalForwardWindow; ; {
		record := h.next(1)
		if record.Kind == terminalForwardFIN {
			break
		}
		if window -= len(record.Data); record.Kind != terminalForwardData || window < 0 {
			t.Fatalf("forward sent %.80q with %d bytes of credit left", record.line, window+len(record.Data))
		}
		got = append(got, record.Data...)
		if window == 0 || len(got) == len(want) {
			h.credit(1, terminalForwardWindow-window)
			window = terminalForwardWindow
		}
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("forwarded %d bytes that differ from the guest's %d", len(got), len(want))
	}
	h.idle()
}

func TestTerminalForwardSlowSocket(t *testing.T) {
	keys, master, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer keys.Close()
	defer master.Close()
	h := startForwardHost(t, master)
	listener, port := listenLoopback(t)
	h.open(1, port)
	slow := acceptLoopback(t, listener)
	if _, err := slow.Write([]byte("s")); err != nil {
		t.Fatal(err)
	}
	h.data(1, 1)
	h.open(2, port)
	echo := acceptLoopback(t, listener)
	go io.Copy(echo, echo)

	sent, credited := 0, 0
	fill := func(outstanding int) {
		for sent-credited < outstanding {
			n := min(outstanding-(sent-credited), terminalForwardChunk)
			h.forward(terminalForwardData, 1, forwardPattern(sent, n))
			sent += n
		}
	}

	served := func() {
		t.Helper()
		h.frame(terminalBytes, []byte("k"))
		if _, err := io.ReadFull(keys, make([]byte, 1)); err != nil {
			t.Fatal(err)
		}
		want := forwardPattern(sent, terminalForwardWindow)
		for chunk := range slices.Chunk(want, terminalForwardChunk) {
			h.forward(terminalForwardData, 2, chunk)
		}
		var got []byte
		for returned := 0; returned < len(want) || len(got) < len(want); {
			record := h.next(2)
			returned += int(record.Credit)
			got = append(got, record.Data...)
		}
		if !bytes.Equal(got, want) {
			t.Fatal("the other forward's echo differs")
		}
		h.credit(2, len(got))
	}

	for stalled := false; !stalled; {
		fill(terminalForwardWindow)
		served()
		stalled = len(h.backlog[1]) == 0
		for _, record := range h.backlog[1] {
			if record.Kind != terminalForwardCredit {
				t.Fatalf("slow forward sent %.80q", record.line)
			}
			credited += int(record.Credit)
		}
		h.backlog[1] = nil
	}

	for {
		fill(terminalForwardWindow + 1)
		record := h.next(1)
		if record.Kind == terminalForwardReset {
			break
		}
		if record.Kind != terminalForwardCredit {
			t.Fatalf("slow forward sent %.80q", record.line)
		}
		credited += int(record.Credit)
	}
	if received := receiveReset(t, slow); received > int64(sent) {
		t.Fatalf("guest socket received %d of %d bytes", received, sent)
	}
	served()
}

func TestTerminalForwardLimit(t *testing.T) {
	h := startForwardHost(t, nil)
	listener, port := listenLoopback(t)
	for id := uint32(1); id <= terminalForwardLimit; id++ {
		h.open(id, port)
		acceptLoopback(t, listener)
	}
	h.open(65, port)
	h.expect(65, "\x1e{\"forward\":65,\"kind\":9}\n")

	h.forward(terminalForwardReset, 1, nil)
	h.open(65, port)
	guest := acceptLoopback(t, listener)
	if _, err := guest.Write([]byte("ok")); err != nil {
		t.Fatal(err)
	}
	if got := h.data(65, 2); string(got) != "ok" {
		t.Fatalf("received %q", got)
	}

	h.open(65, port)
	h.expect(65, "\x1e{\"forward\":65,\"kind\":9}\n")
	receiveReset(t, guest)

	closed, refused := listenLoopback(t)
	closed.Close()
	h.open(66, refused)
	h.expect(66, "\x1e{\"forward\":66,\"kind\":9}\n")
	h.idle()
}

func TestTerminalForwardRefusesHostMistakes(t *testing.T) {
	var records bytes.Buffer
	forwards := newTerminalForwards(&terminalRecords{out: &records})
	defer forwards.close()
	for _, frame := range [][]byte{
		{6, 0, 0, 0, 5, 0, 0, 0, 1, 80},
		{6, 0, 0, 0, 7, 0, 0, 0, 1, 0, 80, 0},
		{6, 0, 0, 0, 6, 0, 0, 0, 0, 0, 80},
		{6, 0, 0, 0, 6, 0, 0, 0, 1, 0, 0},
		{7, 0, 0, 0, 4, 0, 0, 0, 1},
		{7, 0, 0, 0, 5, 0, 0, 0, 0, 'a'},
		{7, 0, 0, 0x80, 5},
		{7, 0, 0, 0, 6, 0, 0, 0, 1, 'a'},
		{8, 0, 0, 0, 5, 0, 0, 0, 1, 0},
		{8, 0, 0, 0, 4, 0, 0, 0, 0},
		{9, 0, 0, 0, 3, 0, 0, 1},
		{10, 0, 0, 0, 4, 0, 0, 0, 1},
		{10, 0, 0, 0, 8, 0, 0, 0, 1, 0, 0, 0, 0},
		{11, 0, 0, 0, 4, 0, 0, 0, 1},
	} {
		if err := terminalInput(bytes.NewReader(frame), nil, nil, forwards); err == nil || err == io.EOF {
			t.Errorf("accepted malformed forward frame %v", frame)
		}
	}
	late := []byte{7, 0, 0, 0, 5, 0, 0, 0, 9, 'a', 8, 0, 0, 0, 4, 0, 0, 0, 9, 9, 0, 0, 0, 4, 0, 0, 0, 9, 10, 0, 0, 0, 8, 0, 0, 0, 9, 0, 0, 0, 1}
	if err := terminalInput(bytes.NewReader(late), nil, nil, forwards); err != io.EOF {
		t.Errorf("frames for an unknown forward returned %v", err)
	}
	if records.Len() != 0 {
		t.Fatalf("malformed and late frames produced %q", records.Bytes())
	}

	h := startForwardHost(t, nil)
	listener, port := listenLoopback(t)
	h.open(1, port)
	acceptLoopback(t, listener)
	h.forward(terminalForwardFIN, 1, nil)
	h.forward(terminalForwardData, 1, []byte("x"))
	h.expect(1, "\x1e{\"forward\":1,\"kind\":9}\n")

	h.open(2, port)
	guest := acceptLoopback(t, listener)
	if _, err := guest.Write([]byte("up")); err != nil {
		t.Fatal(err)
	}
	h.data(2, 2)
	h.credit(2, 3)
	h.expect(2, "\x1e{\"forward\":2,\"kind\":9}\n")
	receiveReset(t, guest)
	h.idle()
}

func TestTerminalForwardBesideDispatch(t *testing.T) {
	if _, err := os.Stat("/dev/ptmx"); os.IsNotExist(err) {
		t.Skip("needs devpts")
	}
	input, send := io.Pipe()
	output, pty := io.Pipe()
	defer output.Close()
	go io.Copy(io.Discard, output)
	stderr, control := io.Pipe()
	records := &terminalRecords{out: control}
	dev, err := openDevTerminal(records)
	if err != nil {
		t.Fatal(err)
	}
	defer dev.close()
	h := newForwardHost(t, send, stderr)
	status := make(chan int, 1)
	go func() {
		code, err := terminal([]string{"24", "80", "xterm", "/bin/sh", "-c", "read line"}, input, pty, records, dev)
		pty.CloseWithError(err)
		status <- code
	}()

	t.Setenv(devTerminalSocket, dev.listener.Addr().String())
	checked := make(chan int, 1)
	go func() {
		code, err := devTerminalCommand([]string{"on", "arm", "--", "true"}, io.Discard, io.Discard)
		if err != nil {
			t.Error(err)
		}
		checked <- code
	}()
	listener, port := listenLoopback(t)
	h.open(1, port)
	guest := acceptLoopback(t, listener)
	want := forwardPattern(0, 150_000)
	go func() {
		guest.Write(want)
		guest.CloseWrite()
	}()
	var got []byte
	for requested, finished := false, false; !requested || !finished; {
		line := h.line()
		if !bytes.HasPrefix(line, []byte(forwardRecordPrefix)) {
			var request devTerminalRequest
			if json.Unmarshal(line[1:], &request) != nil || request.ID == 0 || !slices.Equal(request.Terms, []string{"arm"}) || !slices.Equal(request.Argv, []string{"true"}) {
				t.Fatalf("invalid dispatch request %.80q", line)
			}
			h.frame(terminalCheckExit, binary.BigEndian.AppendUint32(nil, request.ID), []byte{7})
			requested = true
			continue
		}
		switch record := h.decode(line); {
		case record.Forward == 1 && record.Kind == terminalForwardData:
			got = append(got, record.Data...)
			h.credit(1, len(record.Data))
		case record.Forward == 1 && record.Kind == terminalForwardFIN:
			finished = true
		default:
			t.Fatalf("unexpected forward record %.80q", line)
		}
	}
	if code := <-checked; code != 7 || !bytes.Equal(got, want) {
		t.Fatalf("check exited %d and the forward delivered %d of %d bytes", code, len(got), len(want))
	}

	h.open(2, port)
	idle := acceptLoopback(t, listener)
	if _, err := idle.Write([]byte("up")); err != nil {
		t.Fatal(err)
	}
	if got := h.data(2, 2); string(got) != "up" {
		t.Fatalf("received %q", got)
	}
	h.frame(terminalBytes, []byte("\n"))
	if code := <-status; code != 0 {
		t.Fatalf("terminal exited %d", code)
	}
	receiveReset(t, idle)
}
