package main

import (
	"reflect"
	"syscall"
	"testing"
)

type outputWriter struct {
	n   int
	err error
}

func (w outputWriter) Write([]byte) (int, error) { return w.n, w.err }

func TestStubCreditsOnlyDeliveredOutput(t *testing.T) {
	frame := Out{ID: "worker", FD: 2, Data: []byte("abc")}
	credit := func(n int64) Frame { return Credit{ID: frame.ID, FD: frame.FD, Bytes: n} }
	closeFrame := Closed{ID: frame.ID, FD: frame.FD}
	for _, tc := range []struct {
		name   string
		writer outputWriter
		closed bool
		frames []Frame
	}{
		{"complete", outputWriter{3, nil}, false, []Frame{credit(3)}},
		{"broken pipe", outputWriter{0, syscall.EPIPE}, true, []Frame{closeFrame}},
		{"partial failure", outputWriter{2, syscall.ENOSPC}, true, []Frame{credit(2), closeFrame}},
		{"short write", outputWriter{1, nil}, true, []Frame{credit(1), closeFrame}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var sent []Frame
			closed := deliverOutput(tc.writer, frame, func(frame Frame) { sent = append(sent, frame) })
			if closed != tc.closed || !reflect.DeepEqual(sent, tc.frames) {
				t.Fatalf("closed=%v sent=%#v; want closed=%v frames=%#v", closed, sent, tc.closed, tc.frames)
			}
		})
	}
}
