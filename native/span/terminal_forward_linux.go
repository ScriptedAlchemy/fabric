package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

const (
	terminalForwardWindow    = 64 << 10
	terminalForwardChunk     = 32 << 10
	terminalForwardLimit     = 64
	terminalListenerInterval = 500 * time.Millisecond
)

type terminalRecords struct {
	mu  sync.Mutex
	out io.Writer
}

func (r *terminalRecords) Write(record []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.out.Write(record)
}

// The host tells these records from dispatch requests by the leading "forward" field.
type terminalForwardRecord struct {
	Forward uint32 `json:"forward"`
	Kind    byte   `json:"kind"`
	Data    []byte `json:"data,omitempty"`
	Credit  uint32 `json:"credit,omitempty"`
}

type terminalPortsRecord struct {
	Forward uint32   `json:"forward"`
	Kind    byte     `json:"kind"`
	Ports   []uint16 `json:"ports"`
}

type terminalForward struct {
	id     uint32
	cancel context.CancelFunc

	recordsEnded atomic.Bool

	// The fields below are guarded by terminalForwards.mu.
	wake       *sync.Cond
	conn       *net.TCPConn
	retired    bool
	toSocket   []byte
	uncredited int
	hostEnded  bool
	writeDone  bool
	credit     int
	readDone   bool
}

type terminalForwards struct {
	records *terminalRecords
	// session is the terminal's session ID when it offers automatic forwards, and 0 otherwise.
	session int

	mu     sync.Mutex
	live   map[uint32]*terminalForward
	closed bool
}

func newTerminalForwards(records *terminalRecords) *terminalForwards {
	return &terminalForwards{records: records, live: make(map[uint32]*terminalForward)}
}

func (t *terminalForwards) frame(kind byte, payload []byte) error {
	valid := false
	switch kind {
	case terminalForwardOpenAuto:
		valid = t.session != 0 && len(payload) == 6 && binary.BigEndian.Uint16(payload[4:]) != 0
	case terminalForwardOpen:
		valid = len(payload) == 6 && binary.BigEndian.Uint16(payload[4:]) != 0
	case terminalForwardData:
		valid = len(payload) > 4 && len(payload) <= 4+terminalForwardChunk
	case terminalForwardFIN, terminalForwardReset:
		valid = len(payload) == 4
	case terminalForwardCredit:
		valid = len(payload) == 8 && binary.BigEndian.Uint32(payload[4:]) != 0
	}
	if !valid || binary.BigEndian.Uint32(payload) == 0 {
		return errors.New("invalid terminal forward frame")
	}
	id, body := binary.BigEndian.Uint32(payload), payload[4:]
	t.mu.Lock()
	f := t.live[id]
	refused := false
	switch {
	case kind == terminalForwardOpen || kind == terminalForwardOpenAuto:
		refused = f != nil || t.closed || len(t.live) == terminalForwardLimit
		if !refused {
			ctx, cancel := context.WithCancel(context.Background())
			opened := &terminalForward{id: id, cancel: cancel, wake: sync.NewCond(&t.mu), credit: terminalForwardWindow}
			t.live[id] = opened
			go t.run(ctx, opened, binary.BigEndian.Uint16(body), kind == terminalForwardOpenAuto)
		}
	case f == nil:
	case kind == terminalForwardData:
		refused = f.hostEnded || len(body) > terminalForwardWindow-f.uncredited
		if !refused {
			f.toSocket = append(f.toSocket, body...)
			f.uncredited += len(body)
			f.wake.Broadcast()
		}
	case kind == terminalForwardFIN:
		refused = f.hostEnded
		if !refused {
			f.hostEnded = true
			t.endWritesLocked(f)
		}
	case kind == terminalForwardReset:
		f.recordsEnded.Store(true)
		t.retireLocked(f, true)
	case kind == terminalForwardCredit:
		credit := binary.BigEndian.Uint32(body)
		refused = credit > uint32(terminalForwardWindow-f.credit)
		if !refused {
			f.credit += int(credit)
			f.wake.Broadcast()
		}
	}
	t.mu.Unlock()
	if refused && f != nil {
		t.fail(f)
	} else if refused {
		t.emit(nil, terminalForwardRecord{Forward: id, Kind: terminalForwardReset})
	}
	return nil
}

func (t *terminalForwards) run(ctx context.Context, f *terminalForward, port uint16, auto bool) {
	// The listener may have closed, or another process may hold the port since the last scan.
	if auto && !slices.Contains(sessionListenerPorts(t.session, port), port) {
		t.fail(f)
		return
	}
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(int(port))))
	if err != nil {
		t.fail(f)
		return
	}
	t.mu.Lock()
	if f.retired {
		t.mu.Unlock()
		conn.Close()
		return
	}
	f.conn = conn.(*net.TCPConn)
	t.endWritesLocked(f)
	t.mu.Unlock()
	go t.read(f)
	t.write(f)
}

func (t *terminalForwards) read(f *terminalForward) {
	buf := make([]byte, terminalForwardChunk)
	for {
		t.mu.Lock()
		for f.credit == 0 && !f.retired {
			f.wake.Wait()
		}
		limit, retired := min(f.credit, len(buf)), f.retired
		t.mu.Unlock()
		if retired {
			return
		}
		n, err := f.conn.Read(buf[:limit])
		if n > 0 {
			t.mu.Lock()
			f.credit -= n
			t.mu.Unlock()
			if !t.emit(f, terminalForwardRecord{Forward: f.id, Kind: terminalForwardData, Data: buf[:n]}) {
				t.abort(f)
				return
			}
		}
		if err == io.EOF {
			t.mu.Lock()
			f.readDone = true
			t.settleLocked(f)
			t.mu.Unlock()
			t.emit(f, terminalForwardRecord{Forward: f.id, Kind: terminalForwardFIN})
			return
		}
		if err != nil {
			t.fail(f)
			return
		}
	}
}

func (t *terminalForwards) write(f *terminalForward) {
	for {
		t.mu.Lock()
		for len(f.toSocket) == 0 && !f.writeDone && !f.retired {
			f.wake.Wait()
		}
		chunk, stop := f.toSocket, f.writeDone || f.retired
		f.toSocket = nil
		t.mu.Unlock()
		if stop {
			return
		}
		if _, err := f.conn.Write(chunk); err != nil {
			t.fail(f)
			return
		}
		// The slot is free before the host learns that its last bytes were consumed.
		t.mu.Lock()
		f.uncredited -= len(chunk)
		t.endWritesLocked(f)
		t.mu.Unlock()
		if !t.emit(f, terminalForwardRecord{Forward: f.id, Kind: terminalForwardCredit, Credit: uint32(len(chunk))}) {
			t.abort(f)
			return
		}
	}
}

func (t *terminalForwards) endWritesLocked(f *terminalForward) {
	if f.retired || f.writeDone || !f.hostEnded || f.uncredited != 0 || f.conn == nil {
		return
	}
	f.writeDone = true
	// A peer that already reset the connection is reported by the reader.
	f.conn.CloseWrite()
	f.wake.Broadcast()
	t.settleLocked(f)
}

func (t *terminalForwards) settleLocked(f *terminalForward) {
	if f.readDone && f.writeDone {
		t.retireLocked(f, false)
	}
}

func (t *terminalForwards) retireLocked(f *terminalForward, reset bool) {
	if f.retired {
		return
	}
	f.retired = true
	delete(t.live, f.id)
	f.cancel()
	if f.conn != nil {
		if reset {
			f.conn.SetLinger(0)
		}
		f.conn.Close()
	}
	f.wake.Broadcast()
}

func (t *terminalForwards) fail(f *terminalForward) {
	t.mu.Lock()
	retired := f.retired
	t.retireLocked(f, true)
	t.mu.Unlock()
	if !retired {
		t.emit(f, terminalForwardRecord{Forward: f.id, Kind: terminalForwardReset})
	}
}

func (t *terminalForwards) abort(f *terminalForward) {
	f.recordsEnded.Store(true)
	t.mu.Lock()
	t.retireLocked(f, true)
	t.mu.Unlock()
}

func (t *terminalForwards) close() {
	t.mu.Lock()
	t.closed = true
	for _, f := range t.live {
		f.recordsEnded.Store(true)
		t.retireLocked(f, true)
	}
	t.mu.Unlock()
}

func (t *terminalForwards) discover() (stop func()) {
	quit, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(terminalListenerInterval)
		defer ticker.Stop()
		var announced []uint16
		for {
			if ports := sessionListenerPorts(t.session, 0); !slices.Equal(ports, announced) {
				t.announce(ports)
				announced = ports
			}
			select {
			case <-quit:
				return
			case <-ticker.C:
			}
		}
	}()
	return sync.OnceFunc(func() {
		close(quit)
		<-done
	})
}

func (t *terminalForwards) announce(ports []uint16) {
	data, err := json.Marshal(terminalPortsRecord{Kind: terminalForwardPorts, Ports: append([]uint16{}, ports...)})
	if err == nil {
		t.records.Write(append(append([]byte{devTerminalRS}, data...), '\n'))
	}
}

func (t *terminalForwards) emit(f *terminalForward, record terminalForwardRecord) bool {
	data, err := json.Marshal(record)
	if err != nil {
		return false
	}
	line := append(append([]byte{devTerminalRS}, data...), '\n')
	t.records.mu.Lock()
	defer t.records.mu.Unlock()
	if f != nil {
		if record.Kind == terminalForwardReset {
			if f.recordsEnded.Swap(true) {
				return false
			}
		} else if f.recordsEnded.Load() {
			return false
		}
	}
	_, err = t.records.out.Write(line)
	return err == nil
}
