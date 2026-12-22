package main

import (
	"errors"
	"io"
	"os"
	"sync"
	"time"
)

const (
	joinWindow = 5 * time.Millisecond // the longest output waits for more
	joinAfter  = 8                    // chunks of a stream sent at once before it counts as steady
	joinChunk  = 32 << 10
)

// output is where a process's stdout or stderr is read.
type output interface {
	io.ReadCloser
	SetReadDeadline(time.Time) error
}

// joiner gathers steady streams of small writes by one process into fewer chunks. Every chunk costs each hop between
// the members a wakeup, however few bytes it holds.
//
// A stream's first joinAfter chunks go at once. Then a chunk opens a window, and what the stream writes in it goes along.
// Input for the process ends the window and starts the count of joinAfter again, and so does a pause, so a reply to a
// request is not delayed. A window whose second half was silent also starts the count again: the process may be waiting
// for an answer that comes by another way than its input, and then loses at most one window in joinAfter+1 chunks.
//
// At most one stream holds output. Whatever the other one reads sends that first, so stdout and stderr go in the order
// they were read. Reading goes on through a window, so the writer never waits for it.
type joiner struct {
	now     func() time.Time
	mu      sync.Mutex
	streams []*stream
	holding *stream // the stream whose held is not empty
}

// stream is one output of a joiner's process. The joiner's lock guards every field but r, allow and emit.
type stream struct {
	j         *joiner
	r         output
	allow     *allowance
	emit      func([]byte)
	held      []byte // read and not sent
	sent      int    // chunks sent at once since the count began
	input     bool   // the process was sent input since the last window or count
	gathering bool   // a window is open, and input ends it
}

func newJoiner() *joiner { return &joiner{now: time.Now} }

func (j *joiner) add(r output, allow *allowance, emit func([]byte)) *stream {
	s := &stream{j: j, r: r, allow: allow, emit: emit}
	j.mu.Lock()
	defer j.mu.Unlock()
	j.streams = append(j.streams, s)
	return s
}

// sentInput ends the windows and starts the counts again: what the process writes next can be a reply.
func (j *joiner) sentInput() {
	j.mu.Lock()
	defer j.mu.Unlock()
	for _, s := range j.streams {
		s.input = true
		if s.gathering {
			s.r.SetReadDeadline(time.Unix(1, 0))
		}
	}
}

// flush sends what is held. The caller holds mu.
func (j *joiner) flush() {
	s := j.holding
	if s == nil {
		return
	}
	b := s.held[:len(s.held):len(s.held)]
	j.holding, s.held = nil, nil
	s.allow.spend(len(b))
	s.emit(b)
}

// hold adds b, which follows what s holds in its buffer. The caller holds mu.
func (s *stream) hold(b []byte) {
	if s.j.holding == s {
		s.held = s.held[:len(s.held)+len(b)]
		return
	}
	s.j.flush()
	s.j.holding, s.held = s, b
}

// open takes a chunk that arrived outside a window and reports whether it opened one. quiet says that the chunk was a
// while coming, and full that no more fits with it.
func (s *stream) open(b []byte, quiet, full bool) bool {
	s.j.mu.Lock()
	defer s.j.mu.Unlock()
	s.hold(b)
	if s.input || quiet {
		s.input, s.sent = false, 0
	}
	switch {
	case full:
	case s.sent < joinAfter:
		s.sent++
	default:
		s.gathering = s.r.SetReadDeadline(s.j.now().Add(joinWindow)) == nil
	}
	if !s.gathering {
		s.j.flush()
	}
	return s.gathering
}

// gather reads into buf after its first got bytes until the window ends, and sends what is still held.
func (s *stream) gather(buf []byte, got int, last time.Time) error {
	var err error
	for got < len(buf) && err == nil {
		var n int
		if n, err = s.r.Read(buf[got:]); n > 0 {
			last = s.j.now()
			s.j.mu.Lock()
			s.hold(buf[got : got+n])
			s.j.mu.Unlock()
			got += n
		}
	}
	s.j.mu.Lock()
	defer s.j.mu.Unlock()
	s.gathering = false
	s.r.SetReadDeadline(time.Time{})
	if s.j.holding == s {
		s.j.flush()
	}
	if errors.Is(err, os.ErrDeadlineExceeded) {
		if s.j.now().Sub(last) >= joinWindow/2 {
			s.sent = 0
		}
		return nil
	}
	return err
}

// pump reads the stream until end of file and emits it in chunks. It reads only what its allowance lets it send, so a
// writer whose receiver is slow blocks as it would on a full pipe.
func (s *stream) pump() {
	defer s.r.Close()
	for {
		n := s.allow.wait(joinChunk)
		if n == 0 {
			return
		}
		buf := make([]byte, n)
		asked := s.j.now()
		n, err := s.r.Read(buf)
		if last := s.j.now(); n > 0 && s.open(buf[:n], last.Sub(asked) >= joinWindow, n == len(buf) || err != nil) {
			err = s.gather(buf, n, last)
		}
		if err != nil {
			return
		}
	}
}
