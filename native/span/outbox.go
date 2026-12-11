package main

import (
	"bufio"
	"fmt"
	"io"
	"sync"
)

// outbox queues items for one writer goroutine so that a slow reader never blocks the frame loop.
type outbox[T any] struct {
	mu     sync.Mutex
	cond   sync.Cond
	items  []T
	closed bool
}

func newOutbox[T any]() *outbox[T] {
	o := &outbox[T]{}
	o.cond.L = &o.mu
	return o
}

func (o *outbox[T]) push(v T) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if !o.closed {
		o.items = append(o.items, v)
		o.cond.Signal()
	}
}

// close lets the writer drain what is queued and then return.
func (o *outbox[T]) close() {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.closed = true
	o.cond.Signal()
}

// drain hands each queued batch to write until the outbox is closed and empty or write fails.
func (o *outbox[T]) drain(write func([]T) error) error {
	for {
		o.mu.Lock()
		for len(o.items) == 0 && !o.closed {
			o.cond.Wait()
		}
		batch := o.items
		o.items = nil
		done := o.closed && len(batch) == 0
		o.mu.Unlock()
		if done {
			return nil
		}
		if err := write(batch); err != nil {
			return err
		}
	}
}

// frameWriter drains frames to w as JSON lines and flushes after each batch.
func frameWriter(o *outbox[Frame], w io.Writer) error {
	bw := bufio.NewWriterSize(w, 64<<10)
	return o.drain(func(batch []Frame) error {
		for _, f := range batch {
			bw.Write(Encode(f))
			if err := bw.WriteByte('\n'); err != nil {
				return err
			}
		}
		return bw.Flush()
	})
}

// frameReader calls handle for each line read from r. A line that does not decode, or is longer than maxLine, ends it
// with an error.
func frameReader(r io.Reader, handle func(Frame)) error {
	return frameReaderChecked(r, func(f Frame) error {
		handle(f)
		return nil
	})
}

func frameReaderChecked(r io.Reader, handle func(Frame) error) error {
	br := bufio.NewReaderSize(r, 64<<10)
	for {
		line, err := readLine(br)
		if len(line) > 0 {
			if line[len(line)-1] != '\n' {
				return &protocolError{line, io.ErrUnexpectedEOF}
			}
			f, derr := Decode(line[:len(line)-1])
			if derr != nil {
				return &protocolError{line, derr}
			}
			if err := handle(f); err != nil {
				return err
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

// readLine reads up to and including a newline, failing once the line passes maxLine bytes.
func readLine(br *bufio.Reader) ([]byte, error) {
	var line []byte
	for {
		chunk, err := br.ReadSlice('\n')
		if len(line)+len(chunk) > maxLine {
			return nil, &protocolError{chunk[:min(len(chunk), 200)], fmt.Errorf("frame longer than %d bytes", maxLine)}
		}
		line = append(line, chunk...)
		if err != bufio.ErrBufferFull {
			return line, err
		}
	}
}

type protocolError struct {
	line []byte
	err  error
}

func (e *protocolError) Error() string {
	line := e.line
	if len(line) > 200 {
		line = line[:200]
	}
	return "protocol error: " + e.err.Error() + ": " + string(line)
}
