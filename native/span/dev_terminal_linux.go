package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"os"
	"path"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	devTerminalBase   = "/dev/shm"
	devTerminalPrefix = "fabric-terminal-"
	devTerminalSocket = "FABRIC_DEV_TERMINAL_SOCKET"
	devTerminalAgent  = "/run/fabric-span/agent"
	devTerminalRS     = 0x1e
)

type devTerminalRequest struct {
	ID     uint32   `json:"id"`
	Terms  []string `json:"terms,omitempty"`
	Argv   []string `json:"argv,omitempty"`
	Cancel bool     `json:"cancel,omitempty"`
}

func (r devTerminalRequest) record() ([]byte, error) {
	data, err := json.Marshal(r)
	if err != nil {
		return nil, err
	}
	if len(data)+2 > terminalFrameLimit {
		return nil, errors.New("fabric on request exceeds 64 KiB")
	}
	return append(append([]byte{devTerminalRS}, data...), '\n'), nil
}

func (r devTerminalRequest) validate() error {
	if r.ID != 0 || r.Cancel || len(r.Terms) == 0 || len(r.Argv) == 0 || r.Argv[0] == "" {
		return errors.New("expected fabric on TERM [TERM ...] -- CMD [ARG ...]")
	}
	remaining := terminalFrameLimit
	for _, group := range [][]string{r.Terms, r.Argv} {
		for _, arg := range group {
			remaining -= len(arg) + 3 // JSON quotes and separator
			if remaining < 0 {
				return errors.New("fabric on request exceeds 64 KiB")
			}
			if !utf8.ValidString(arg) || strings.ContainsRune(arg, 0) {
				return errors.New("fabric on requires UTF-8 arguments without NUL bytes")
			}
		}
	}
	for _, term := range r.Terms {
		if term == "" {
			return errors.New("fabric on requires nonempty placement terms")
		}
	}
	return nil
}

type devTerminalClient struct {
	conn     *net.UnixConn
	id       uint32
	finished bool
}

type devTerminal struct {
	dir      string
	listener *net.UnixListener
	requests io.Writer

	// The slot and stderr writes share the lock so that a cancel precedes the next request.
	mu     sync.Mutex
	client *devTerminalClient
	lastID uint32
	closed bool
}

func openDevTerminal(requests io.Writer) (*devTerminal, error) {
	dir, err := os.MkdirTemp(devTerminalBase, devTerminalPrefix)
	if err != nil {
		return nil, err
	}
	if err := os.Symlink(devTerminalAgent, path.Join(dir, "fabric")); err != nil {
		os.RemoveAll(dir)
		return nil, err
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path.Join(dir, "on.sock"), Net: "unix"})
	if err != nil {
		os.RemoveAll(dir)
		return nil, err
	}
	dev := &devTerminal{dir: dir, listener: listener, requests: requests}
	go dev.accept()
	return dev, nil
}

func (d *devTerminal) environment() []string {
	search := os.Getenv("PATH")
	if search == "" {
		search = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
	}
	return []string{"PATH=" + d.dir + ":" + search, devTerminalSocket + "=" + d.listener.Addr().String()}
}

// The dispatch socket and its PATH entry belong to the origin. Other
// /dev/shm references must still keep the command on that member.
func remoteTerminalEnv(env []string) []string {
	for i, entry := range env {
		socket, ok := strings.CutPrefix(entry, devTerminalSocket+"=")
		if !ok || path.Base(socket) != "on.sock" {
			continue
		}
		dir := path.Dir(socket)
		if path.Dir(dir) != devTerminalBase || !strings.HasPrefix(path.Base(dir), devTerminalPrefix) || socket != dir+"/on.sock" {
			continue
		}
		remote := append(env[:i:i], env[i+1:]...)
		for j, value := range remote {
			if search, ok := strings.CutPrefix(value, "PATH="+dir+":"); ok {
				remote[j] = "PATH=" + search
			}
		}
		return remote
	}
	return env
}

func isDevTerminalHelper(tid int, file string) bool {
	dir := path.Dir(file)
	if path.Base(file) != "fabric" || path.Dir(dir) != devTerminalBase || !strings.HasPrefix(path.Base(dir), devTerminalPrefix) {
		return false
	}
	target, err := os.Readlink(taskFile(tid, file))
	return err == nil && target == devTerminalAgent
}

func (d *devTerminal) accept() {
	for {
		conn, err := d.listener.AcceptUnix()
		if err != nil {
			return
		}
		d.mu.Lock()
		if d.closed || d.client != nil {
			d.mu.Unlock()
			conn.Write([]byte{0})
			conn.Close()
			continue
		}
		client := &devTerminalClient{conn: conn}
		d.client = client
		d.mu.Unlock()
		go d.serve(client)
	}
}

func (d *devTerminal) close() {
	d.listener.Close()
	d.mu.Lock()
	d.closed = true
	d.releaseLocked(d.client)
	d.mu.Unlock()
	os.RemoveAll(d.dir)
}

func (d *devTerminal) releaseLocked(client *devTerminalClient) {
	if client == nil || d.client != client {
		return
	}
	if client.id != 0 && !client.finished {
		record, _ := (devTerminalRequest{ID: client.id, Cancel: true}).record()
		d.requests.Write(record)
	}
	d.client = nil
	client.conn.Close()
}

func (d *devTerminal) release(client *devTerminalClient) {
	d.mu.Lock()
	d.releaseLocked(client)
	d.mu.Unlock()
}

func (d *devTerminal) serve(client *devTerminalClient) {
	defer d.release(client)
	if _, err := client.conn.Write([]byte{1}); err != nil {
		return
	}
	reader := bufio.NewReaderSize(client.conn, terminalFrameLimit)
	line, err := reader.ReadSlice('\n')
	if errors.Is(err, bufio.ErrBufferFull) {
		client.reject(errors.New("fabric on request exceeds 64 KiB"))
		return
	}
	if err != nil {
		return
	}
	var request devTerminalRequest
	if len(line) < 2 || line[0] != devTerminalRS || !utf8.Valid(line) || json.Unmarshal(line[1:], &request) != nil {
		client.reject(errors.New("invalid fabric on request"))
		return
	}
	if err := request.validate(); err != nil {
		client.reject(err)
		return
	}
	if err := d.submit(client, request); err != nil {
		client.reject(err)
		return
	}
	// No further client input is expected. EOF also catches a client killed by the PTY's foreground signal.
	reader.ReadByte()
}

func (d *devTerminal) submit(client *devTerminalClient, request devTerminalRequest) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.client != client {
		return net.ErrClosed
	}
	if d.lastID == math.MaxUint32 {
		return errors.New("fabric on request IDs exhausted for this terminal")
	}
	request.ID = d.lastID + 1
	record, err := request.record()
	if err != nil {
		return err
	}
	n, err := d.requests.Write(record)
	if err != nil {
		return err
	}
	if n != len(record) {
		return io.ErrShortWrite
	}
	d.lastID = request.ID
	client.id = request.ID
	return nil
}

func readDevTerminalReply(input io.Reader, header [5]byte, data []byte) ([]byte, error) {
	n := binary.BigEndian.Uint32(header[1:])
	if n < 5 || n > terminalFrameLimit || header[0] == terminalCheckExit && n != 5 {
		return nil, fmt.Errorf("invalid fabric on reply size %d", n)
	}
	if _, err := io.ReadFull(input, data[:n]); err != nil {
		if err == io.EOF {
			return nil, io.ErrUnexpectedEOF
		}
		return nil, err
	}
	if binary.BigEndian.Uint32(data[:4]) == 0 {
		return nil, errors.New("invalid fabric on reply ID")
	}
	return data[:n], nil
}

func (d *devTerminal) reply(header [5]byte, payload []byte) {
	id := binary.BigEndian.Uint32(payload[:4])
	d.mu.Lock()
	client := d.client
	if client == nil || client.id != id || client.finished {
		d.mu.Unlock()
		return
	}
	finished := header[0] == terminalCheckExit
	client.finished = finished
	d.mu.Unlock()

	// Backpressure comes from the socket. A reader that stops consuming output cannot hold the PTY indefinitely.
	client.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	parts := net.Buffers{header[:], payload}
	if _, err := parts.WriteTo(client.conn); err != nil || finished {
		d.release(client)
	}
}

func (c *devTerminalClient) reject(err error) {
	writeDevTerminalReply(c.conn, terminalCheckStderr, []byte("fabric on: "+err.Error()+"\n"))
	writeDevTerminalReply(c.conn, terminalCheckExit, []byte{2})
}

func writeDevTerminalReply(conn *net.UnixConn, kind byte, data []byte) {
	var header [9]byte
	header[0] = kind
	binary.BigEndian.PutUint32(header[1:5], uint32(4+len(data)))
	binary.BigEndian.PutUint32(header[5:], 1)
	parts := net.Buffers{header[:], data}
	parts.WriteTo(conn)
}

func devTerminalCommand(args []string, stdout, stderr io.Writer) (int, error) {
	separator := 0
	for i, arg := range args {
		if arg == "--" {
			separator = i
			break
		}
	}
	if len(args) == 0 || args[0] != "on" || separator < 2 {
		return 2, errors.New("expected fabric on TERM [TERM ...] -- CMD [ARG ...]")
	}
	request := devTerminalRequest{Terms: args[1:separator], Argv: args[separator+1:]}
	if err := request.validate(); err != nil {
		return 2, err
	}
	record, err := request.record()
	if err != nil {
		return 2, err
	}
	socket := os.Getenv(devTerminalSocket)
	if socket == "" {
		return 1, errors.New("fabric on requires an active development terminal")
	}
	conn, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: socket, Net: "unix"})
	if err != nil {
		return 1, err
	}
	defer conn.Close()
	var header [5]byte
	if _, err := io.ReadFull(conn, header[:1]); err != nil {
		return 1, err
	}
	if header[0] != 1 {
		return 1, errors.New("another fabric on check is running")
	}
	if _, err := conn.Write(record); err != nil {
		return 1, err
	}
	var data [terminalFrameLimit]byte
	for {
		if _, err := io.ReadFull(conn, header[:]); err != nil {
			return 1, fmt.Errorf("read check reply: %w", err)
		}
		payload, err := readDevTerminalReply(conn, header, data[:])
		if err != nil {
			return 1, err
		}
		switch header[0] {
		case terminalCheckStdout:
			_, err = stdout.Write(payload[4:])
		case terminalCheckStderr:
			_, err = stderr.Write(payload[4:])
		case terminalCheckExit:
			// Wait for the broker to release the slot before another shell command can connect.
			code := int(payload[4])
			if _, err := conn.Read(header[:1]); err != io.EOF {
				return 1, errors.New("invalid data after fabric on exit")
			}
			return code, nil
		default:
			return 1, errors.New("invalid fabric on reply kind")
		}
		if err != nil {
			return 1, err
		}
	}
}

func runDevTerminalClient(args []string) int {
	code, err := devTerminalCommand(args, os.Stdout, os.Stderr)
	if err != nil {
		fmt.Fprintln(os.Stderr, "fabric on:", err)
	}
	return code
}
