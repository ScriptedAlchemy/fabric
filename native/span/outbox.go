package main

import (
	"bufio"
	"encoding/binary"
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

// frameWriter flushes each batch while preserving the order of control and data frames.
func frameWriter(o *outbox[Frame], w io.Writer) error {
	bw := bufio.NewWriterSize(w, 64<<10)
	writeData := func(id string, fd int, data []byte) error {
		header, err := encodeDataHeader(id, fd, data)
		if err != nil {
			return err
		}
		if _, err := bw.Write(header[:]); err != nil {
			return err
		}
		_, err = bw.Write(data)
		return err
	}
	return o.drain(func(batch []Frame) error {
		for _, f := range batch {
			var err error
			switch v := f.(type) {
			case In:
				err = writeData(v.ID, 0, v.Data)
			case Out:
				if v.FD != 1 && v.FD != 2 {
					return fmt.Errorf("invalid Span output stream %d", v.FD)
				}
				err = writeData(v.ID, v.FD, v.Data)
			default:
				line := append(Encode(f), '\n')
				if len(line) > maxLine {
					return fmt.Errorf("control frame longer than %d bytes", maxLine)
				}
				_, err = bw.Write(line)
			}
			if err != nil {
				return err
			}
		}
		return bw.Flush()
	})
}

// frameReader calls handle for each complete frame. An invalid or partial frame ends it with an error.
func frameReader(r io.Reader, handle func(Frame)) error {
	return frameReaderChecked(r, func(f Frame) error {
		handle(f)
		return nil
	})
}

func frameReaderChecked(r io.Reader, handle func(Frame) error) error {
	br := bufio.NewReaderSize(r, 64<<10)
	for {
		first, err := br.Peek(1)
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		var f Frame
		if first[0] == 0 {
			f, err = readDataFrame(br)
		} else {
			f, err = readControlFrame(br)
		}
		if err != nil {
			return err
		}
		if err := handle(f); err != nil {
			return err
		}
	}
}

func readDataFrame(br *bufio.Reader) (Frame, error) {
	var header [dataHeaderBytes]byte
	if _, err := io.ReadFull(br, header[:dataPrefixBytes]); err != nil {
		return nil, fmt.Errorf("Span data frame header: %w", err)
	}
	fd, size := int(header[1]), binary.LittleEndian.Uint32(header[2:])
	if fd > 2 || size == 0 || size > maxData {
		return nil, fmt.Errorf("invalid Span data frame header")
	}
	if _, err := io.ReadFull(br, header[dataPrefixBytes:]); err != nil {
		return nil, fmt.Errorf("Span data frame process id: %w", err)
	}
	data := make([]byte, size)
	if _, err := io.ReadFull(br, data); err != nil {
		return nil, fmt.Errorf("Span data frame payload: %w", err)
	}
	id := formatProcessID(header[dataPrefixBytes:])
	if fd == 0 {
		return In{ID: id, Data: data}, nil
	}
	return Out{ID: id, FD: fd, Data: data}, nil
}

func readControlFrame(br *bufio.Reader) (Frame, error) {
	line, err := readLine(br)
	if err == io.EOF {
		return nil, &protocolError{line, io.ErrUnexpectedEOF}
	}
	if err != nil {
		return nil, err
	}
	f, err := Decode(line[:len(line)-1])
	if err != nil {
		return nil, &protocolError{line, err}
	}
	return f, nil
}

// readLine reads a control frame including its newline.
func readLine(br *bufio.Reader) ([]byte, error) {
	var line []byte
	for {
		chunk, err := br.ReadSlice('\n')
		if len(line)+len(chunk) > maxLine || (len(line)+len(chunk) == maxLine && err != nil) {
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
