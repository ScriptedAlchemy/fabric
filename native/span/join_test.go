package main

import (
	"io"
	"os"
	"slices"
	"testing"
	"time"
)

// script is an output that a test writes: each write arrives a while after the one before it, on the script's clock.
type script struct {
	clock    time.Time
	deadline time.Time
	after    []time.Duration
	before   func(write int) // runs before a write arrives
	next     int
}

func (s *script) Read(p []byte) (int, error) {
	if s.next == len(s.after) {
		return 0, io.EOF
	}
	if s.before != nil {
		before := s.before
		s.before = nil
		before(s.next)
		s.before = before
	}
	at := s.clock.Add(s.after[s.next])
	if !s.deadline.IsZero() && at.After(s.deadline) {
		if s.deadline.After(s.clock) {
			s.after[s.next] = at.Sub(s.deadline)
			s.clock = s.deadline
		}
		return 0, os.ErrDeadlineExceeded
	}
	s.clock = at
	s.next++
	p[0] = 'x'
	return 1, nil
}

func (s *script) SetReadDeadline(t time.Time) error { s.deadline = t; return nil }
func (s *script) Close() error                      { return nil }

// chunks pumps the script and returns the size of each chunk sent.
func (s *script) chunks(before func(j *joiner, write int)) (sizes []int) {
	s.clock = time.Unix(1000, 0)
	j := newJoiner(s)
	j.now = func() time.Time { return s.clock }
	if before != nil {
		s.before = func(write int) { before(j, write) }
	}
	pump(j, newAllowance(), func(b []byte) { sizes = append(sizes, len(b)) })
	return sizes
}

func every(gap time.Duration, writes int) *script {
	return &script{after: slices.Repeat([]time.Duration{gap}, writes)}
}

const pace = joinWindow / 5 // of a stream slow enough to count its writes in a window

func ones(n int) []int { return slices.Repeat([]int{1}, n) }

func TestASteadyStreamIsGatheredOnceItHasShownItself(t *testing.T) {
	const together = int(joinWindow / pace)
	want := append(ones(joinAfter), slices.Repeat([]int{1 + together}, 10)...)
	if got := every(pace, joinAfter+10*(1+together)).chunks(nil); !slices.Equal(got, want) {
		t.Fatalf("chunks %v, want %v", got, want)
	}
}

func TestAWriterThatNeverPausesFillsItsChunks(t *testing.T) {
	got := every(0, joinAfter+64<<10).chunks(nil)
	if want := append(ones(joinAfter), 32<<10, 32<<10); !slices.Equal(got, want) {
		t.Fatalf("chunks %v, want %v", got, want)
	}
}

func TestWritesFurtherApartThanTheWindowGoAtOnce(t *testing.T) {
	if got := every(joinWindow, 100).chunks(nil); !slices.Equal(got, ones(100)) {
		t.Fatalf("chunks %v", got)
	}
}

func TestAReplyIsNotGathered(t *testing.T) {
	// Each write answers input, however close together they are.
	s := every(pace, 100)
	if got := s.chunks(func(j *joiner, _ int) { j.sentInput() }); !slices.Equal(got, ones(100)) {
		t.Fatalf("chunks %v", got)
	}
}

func TestInputDuringAStreamSendsWhatIsGathered(t *testing.T) {
	const at = joinAfter + 3 // two writes into a window
	s := every(pace, at+joinAfter)
	asked := false
	got := s.chunks(func(j *joiner, write int) {
		if write == at && !asked {
			asked = true
			j.sentInput()
		}
	})
	if want := slices.Concat(ones(joinAfter), []int{3}, ones(joinAfter)); !slices.Equal(got, want) {
		t.Fatalf("chunks %v, want %v", got, want)
	}
}

// lockstep is a process that writes again soon after its last write was sent.
type lockstep struct {
	script
	written bool
}

func (l *lockstep) Read(p []byte) (int, error) {
	if l.written {
		l.clock = l.deadline
		return 0, os.ErrDeadlineExceeded
	}
	l.written = true
	return l.script.Read(p)
}

func TestExchangesOutsideInputLoseOneWindowInNine(t *testing.T) {
	l := &lockstep{script: *every(pace, 90)}
	start := l.clock
	j := newJoiner(l)
	j.now = func() time.Time { return l.clock }
	pump(j, newAllowance(), func([]byte) { l.written = false })
	if lost, want := l.clock.Sub(start)-90*pace, 10*joinWindow; lost != want {
		t.Fatalf("90 exchanges lost %v, want %v", lost, want)
	}
}

func TestPumpKeepsEveryByteOfARealPipe(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	const writes = 20_000
	go func() {
		for i := range writes {
			w.Write([]byte{byte(i), byte(i >> 8)})
		}
		w.Close()
	}()
	allow, total := newAllowance(), 0
	pump(newJoiner(r), allow, func(b []byte) {
		for _, c := range b {
			i := total / 2
			if want := byte(i >> (8 * (total % 2))); c != want {
				t.Fatalf("byte %d is %d, want %d", total, c, want)
			}
			total++
		}
		allow.grant(int64(len(b)))
	})
	if total != 2*writes {
		t.Fatalf("got %d bytes, want %d", total, 2*writes)
	}
}
