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
	joinAfter  = 8                    // chunks sent at once before output counts as a stream
)

// output is where a process's stdout or stderr is read.
type output interface {
	io.ReadCloser
	SetReadDeadline(time.Time) error
}

// joiner gathers a steady stream of small writes into fewer chunks. Every chunk costs each hop between the members a
// wakeup, however few bytes it holds.
//
// Output goes at once for the first joinAfter chunks after input for the process or after a quiet spell, so a reply to a
// request is not delayed. A window that gathered nothing starts that count again: a process that waits for an answer by
// another way than its input loses at most one window in joinAfter exchanges. Reading goes on through the window, so the
// writer never waits for it.
type joiner struct {
	r         output
	now       func() time.Time
	sent      int // chunks sent at once since the count began; only gather uses it
	mu        sync.Mutex
	input     bool // the process was sent input since the last chunk
	gathering bool // a window is open, and input ends it
}

func newJoiner(r output) *joiner { return &joiner{r: r, now: time.Now} }

// sentInput sends what is gathered and starts the count again: what the process writes next can be a reply.
func (j *joiner) sentInput() {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.input = true
	if j.gathering {
		j.r.SetReadDeadline(time.Unix(1, 0))
	}
}

// open starts a window if the output is a stream.
func (j *joiner) open(quiet bool) bool {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.input || quiet {
		j.input, j.sent = false, 0
	}
	if j.sent < joinAfter {
		j.sent++
		return false
	}
	j.gathering = j.r.SetReadDeadline(j.now().Add(joinWindow)) == nil
	return j.gathering
}

func (j *joiner) close() {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.gathering = false
	j.r.SetReadDeadline(time.Time{})
}

// gather adds to the got bytes at the start of buf what arrives within the window. quiet says that they were a while
// coming.
func (j *joiner) gather(buf []byte, got int, quiet bool) (int, error) {
	if got == len(buf) || !j.open(quiet) {
		return got, nil
	}
	defer j.close()
	first := got
	for got < len(buf) {
		n, err := j.r.Read(buf[got:])
		got += n
		if err != nil {
			if got == first {
				j.sent = 0
			}
			if errors.Is(err, os.ErrDeadlineExceeded) {
				err = nil
			}
			return got, err
		}
	}
	return got, nil
}

// pump reads the joiner's output until end of file and hands each chunk to emit. It reads only what allow lets it send,
// so a writer whose receiver is slow blocks as it would on a full pipe.
func pump(j *joiner, allow *allowance, emit func([]byte)) {
	defer j.r.Close()
	for {
		n := allow.wait(32 << 10)
		if n == 0 {
			return
		}
		buf := make([]byte, n)
		asked := j.now()
		n, err := j.r.Read(buf)
		if err == nil {
			n, err = j.gather(buf, n, j.now().Sub(asked) >= joinWindow)
		}
		if n > 0 {
			allow.spend(n)
			emit(buf[:n])
		}
		if err != nil {
			return
		}
	}
}
