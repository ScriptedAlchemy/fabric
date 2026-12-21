package main

import (
	"bytes"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"math/big"
	"slices"
	"strconv"
	"strings"
)

// Frame is a binary data frame or a line of JSON control.
type Frame interface{ kind() string }

type Hello struct {
	Member string `json:"member"`
	CPUs   int    `json:"cpus"`
	Kernel string `json:"kernel"`
	Arch   string `json:"arch"`
}

// Capacity tells the origin what the other members offer: their vCPUs, and how many processes they are running, summed.
// Each member counts its own last reading plus the processes the hub sent it that the reading cannot show. Routed is how
// many of the origin's spawn frames the hub had received when it built the frame, and all of them are in Running or have
// exited, so the origin counts only the spawns it sent after those. The hub sends it when the span starts and again each
// time a member reports a new reading. Members is the names the other members advertised, which FABRIC_SPAN_TARGET is
// matched against.
type Capacity struct {
	Remote  int      `json:"remote"`
	Running int      `json:"running"`
	Routed  int      `json:"routed"`
	Members []string `json:"members"`
}

// maxMembers is the most members a span has, the origin included.
const maxMembers = 64

// Load is a member's reading of its own guest: the runnable tasks it shows. Started is how many of the spawns the hub sent
// it, counted in the order it received them, had started or failed to start when it took the reading, so the reading
// shows each of them that still runs. Only members other than the origin send it, and only while they run a process or
// show load.
type Load struct {
	Running int `json:"running"`
	Started int `json:"started"`
}

type StdinMode string

const (
	StdinStream StdinMode = "stream"      // input from the caller or a placed process's origin
	StdinNull   StdinMode = "null-device" // /dev/null, opened for reading
	StdinEOF    StdinMode = "eof-pipe"    // a drained pipe with no writer
)

// Spawn starts a process. For the root command, marked by Supervise, Env lists overrides of the member's own
// environment and an empty Cwd is the member's own directory. Otherwise Env and Cwd are exact, and Root is the id of
// the root command the process descends from. Target is the name of the one member FABRIC_SPAN_TARGET pinned the process
// to: the hub places it there or nowhere, and that member starts it only under that name.
type Spawn struct {
	ID        string    `json:"id"`
	Root      string    `json:"root,omitempty"`
	Target    string    `json:"target,omitempty"`
	Path      string    `json:"path"`
	Argv      []string  `json:"argv"`
	Env       []string  `json:"env"`
	Cwd       string    `json:"cwd"`
	Stdin     StdinMode `json:"stdin"`
	Sockets   int       `json:"sockets,omitempty"` // bits 0..2 identify anonymous stream socket stdio
	Supervise bool      `json:"supervise,omitempty"`
	// The caller's credentials for a redirected process. Absent means the member's own.
	UID     *uint32   `json:"uid,omitempty"`
	GID     *uint32   `json:"gid,omitempty"`
	Groups  *[]uint32 `json:"groups,omitempty"`
	Umask   *int      `json:"umask,omitempty"`
	Rlimits []Rlimit  `json:"rlimits,omitempty"`
}

// Rlimit is one resource limit. A nil Soft or Hard is RLIM_INFINITY.
type Rlimit struct {
	Resource int     `json:"resource"`
	Soft     *uint64 `json:"soft"`
	Hard     *uint64 `json:"hard"`
}

// UnmarshalJSON requires exactly resource, soft and hard; soft and hard may be null.
func (r *Rlimit) UnmarshalJSON(b []byte) error {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(b, &fields); err != nil {
		return err
	}
	if len(fields) != 3 || fields["resource"] == nil || fields["soft"] == nil || fields["hard"] == nil {
		return fmt.Errorf("an rlimit has exactly resource, soft and hard")
	}
	type plain Rlimit
	return json.Unmarshal(b, (*plain)(r))
}

type In struct {
	ID   string
	Data []byte
}

type InEnd struct {
	ID string `json:"id"`
}

type Out struct {
	ID   string
	FD   int
	Data []byte
}

type OutEnd struct {
	ID string `json:"id"`
	FD int    `json:"fd"`
}

type Signal struct {
	ID     string `json:"id"`
	Signal int    `json:"signal"`
}

// Exit carries exactly one of Status, Signal and Error.
type Exit struct {
	ID           string  `json:"id"`
	Status       *int    `json:"status,omitempty"`
	Signal       *int    `json:"signal,omitempty"`
	Error        *string `json:"error,omitempty"`
	NeverStarted bool    `json:"neverStarted,omitempty"`
	Lost         bool    `json:"lost,omitempty"`
}

type StubDone struct {
	ID string `json:"id"`
}

type Skip struct {
	ID   string `json:"id"`
	Root string `json:"root"`
}

// Credit adds Bytes to the sender's allowance for one stream of a process.
type Credit struct {
	ID    string `json:"id"`
	FD    int    `json:"fd"`
	Bytes int64  `json:"bytes"`
}

// Closed tells the sender of fd 1 or 2 that the receiving end is gone.
type Closed struct {
	ID string `json:"id"`
	FD int    `json:"fd"`
}

type Stats struct {
	ID        string  `json:"id"`
	UserMs    float64 `json:"userMs"`
	SystemMs  float64 `json:"systemMs"`
	ElapsedMs float64 `json:"elapsedMs"`
	MaxRssKiB float64 `json:"maxRssKiB"`
}

func (Hello) kind() string    { return "hello" }
func (Capacity) kind() string { return "capacity" }
func (Load) kind() string     { return "load" }
func (Spawn) kind() string    { return "spawn" }
func (In) kind() string       { return "in" }
func (InEnd) kind() string    { return "in-end" }
func (Out) kind() string      { return "out" }
func (OutEnd) kind() string   { return "out-end" }
func (Signal) kind() string   { return "signal" }
func (Exit) kind() string     { return "exit" }
func (StubDone) kind() string { return "stub-done" }
func (Skip) kind() string     { return "skip" }
func (Stats) kind() string    { return "stats" }
func (Credit) kind() string   { return "credit" }
func (Closed) kind() string   { return "closed" }

const (
	// maxLine is the longest control frame, newline included.
	maxLine         = 4 << 20
	dataPrefixBytes = 6
	dataHeaderBytes = dataPrefixBytes + 16
	// maxFrameNodes matches spanFrameNodes in packages/contract/src/span.ts.
	maxFrameNodes = 10_000
	// maxData is the most raw bytes one in or out frame carries.
	maxData = 64 << 10
	// initialCredit is each stream's allowance when its process starts.
	initialCredit = 1 << 20
	maxCredit     = 1<<31 - 1
	maxLimit      = 1<<53 - 1
)

type shape struct {
	required, optional []string
	integers           []string // the top-level fields that carry an integer, in any spelling the TypeScript codec accepts
	decode             func([]byte) (Frame, error)
}

func decodeInto[T Frame](line []byte) (Frame, error) {
	var v T
	err := json.Unmarshal(line, &v)
	return v, err
}

var shapes = map[string]shape{
	"hello":     {[]string{"member", "cpus", "kernel", "arch"}, nil, []string{"cpus"}, decodeInto[Hello]},
	"capacity":  {[]string{"remote", "running", "routed", "members"}, nil, []string{"remote", "running", "routed"}, decodeInto[Capacity]},
	"load":      {[]string{"running", "started"}, nil, []string{"running", "started"}, decodeInto[Load]},
	"spawn":     {[]string{"id", "path", "argv", "env", "cwd", "stdin"}, []string{"root", "target", "supervise", "uid", "gid", "groups", "umask", "rlimits", "sockets"}, []string{"uid", "gid", "umask", "sockets"}, decodeInto[Spawn]},
	"in-end":    {[]string{"id"}, nil, nil, decodeInto[InEnd]},
	"out-end":   {[]string{"id", "fd"}, nil, []string{"fd"}, decodeInto[OutEnd]},
	"signal":    {[]string{"id", "signal"}, nil, []string{"signal"}, decodeInto[Signal]},
	"exit":      {[]string{"id"}, []string{"status", "signal", "error", "neverStarted", "lost"}, []string{"status", "signal"}, decodeInto[Exit]},
	"stub-done": {[]string{"id"}, nil, nil, decodeInto[StubDone]},
	"skip":      {[]string{"id", "root"}, nil, nil, decodeInto[Skip]},
	"stats":     {[]string{"id", "userMs", "systemMs", "elapsedMs", "maxRssKiB"}, nil, nil, decodeInto[Stats]},
	"credit":    {[]string{"id", "fd", "bytes"}, nil, []string{"fd", "bytes"}, decodeInto[Credit]},
	"closed":    {[]string{"id", "fd"}, nil, []string{"fd"}, decodeInto[Closed]},
}

// wireInteger returns the canonical digits of a JSON number token whose exact value is an integer from 0 to 2^53-1, as
// the TypeScript codec reads one: 1.0, 1e0 and 10e-1 are 1, and 2^53, -1 and 1.5 are not integers it accepts.
func wireInteger(token []byte) ([]byte, bool) {
	if len(token) == 0 || token[0] != '-' && (token[0] < '0' || token[0] > '9') {
		return nil, false
	}
	if n, err := strconv.ParseUint(string(token), 10, 64); err == nil {
		return token, n <= maxLimit
	}
	value, ok := new(big.Rat).SetString(string(token))
	if !ok || !value.IsInt() || value.Sign() < 0 || value.Num().Cmp(big.NewInt(maxLimit)) > 0 {
		return nil, false
	}
	return []byte(value.Num().String()), true
}

// duplicateKey returns an error when a JSON object anywhere in line repeats a key, which the TypeScript codec refuses
// and encoding/json would read as the last one. The caller has checked that line is valid JSON.
func duplicateKey(line []byte) error {
	type level struct {
		names   map[string]struct{} // nil for an array
		wantKey bool
	}
	var stack []*level
	valueDone := func() {
		if n := len(stack); n > 0 && stack[n-1].names != nil {
			stack[n-1].wantKey = true
		}
	}
	dec := json.NewDecoder(bytes.NewReader(line))
	for {
		token, err := dec.Token()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		switch t := token.(type) {
		case json.Delim:
			switch t {
			case '{':
				stack = append(stack, &level{names: map[string]struct{}{}, wantKey: true})
			case '[':
				stack = append(stack, &level{})
			default:
				stack = stack[:len(stack)-1]
				valueDone()
			}
		case string:
			if n := len(stack); n > 0 && stack[n-1].names != nil && stack[n-1].wantKey {
				top := stack[n-1]
				if _, seen := top.names[t]; seen {
					return fmt.Errorf("repeated field %q", t)
				}
				top.names[t] = struct{}{}
				top.wantKey = false
			} else {
				valueDone()
			}
		default:
			valueDone()
		}
	}
}

// Encode returns a control frame as a JSON line without its newline.
func Encode(f Frame) []byte {
	switch f.(type) {
	case In, Out:
		panic("data frames have no JSON representation")
	}
	body, err := json.Marshal(f)
	if err != nil {
		panic(err)
	}
	line := append([]byte(`{"t":"`+f.kind()+`"`), ',')
	return append(line, body[1:]...)
}

// Process IDs are canonical lowercase UUID strings in controls and 16 raw bytes in data frames.
func formatProcessID(raw []byte) string {
	var id [36]byte
	hex.Encode(id[:8], raw[:4])
	id[8] = '-'
	hex.Encode(id[9:13], raw[4:6])
	id[13] = '-'
	hex.Encode(id[14:18], raw[6:8])
	id[18] = '-'
	hex.Encode(id[19:23], raw[8:10])
	id[23] = '-'
	hex.Encode(id[24:], raw[10:])
	return string(id[:])
}

func newProcessID() string {
	var raw [16]byte
	rand.Read(raw[:])
	raw[6] = (raw[6] & 0x0f) | 0x40
	raw[8] = (raw[8] & 0x3f) | 0x80
	return formatProcessID(raw[:])
}

const zeroProcessID = "00000000-0000-0000-0000-000000000000"

func parseProcessID(id string, raw []byte) bool {
	if len(id) != len(zeroProcessID) {
		return false
	}
	var digits [32]byte
	next := 0
	for i := range len(id) {
		c := id[i]
		switch i {
		case 8, 13, 18, 23:
			if c != '-' {
				return false
			}
		default:
			if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
				return false
			}
			digits[next] = c
			next++
		}
	}
	hex.Decode(raw, digits[:])
	return true
}

func encodeDataHeader(id string, fd int, data []byte) ([dataHeaderBytes]byte, error) {
	var header [dataHeaderBytes]byte
	if fd < 0 || fd > 2 || len(data) == 0 || len(data) > maxData || !parseProcessID(id, header[dataPrefixBytes:]) {
		return header, fmt.Errorf("invalid Span data frame")
	}
	header[1] = byte(fd)
	binary.LittleEndian.PutUint32(header[2:], uint32(len(data)))
	return header, nil
}

// spawnFitsWire checks the complete spawn before the supervisor replaces an exec with a stub. JSON counts each
// value, including arrays and objects, toward its node limit; field names do not count. The byte limit includes LF.
func spawnFitsWire(s Spawn, byteLimit, nodeLimit int) bool {
	nodes := 8 + len(s.Argv) + len(s.Env) // the frame object, t, and the six required Spawn fields
	if s.Root != "" {
		nodes++
	}
	if s.Target != "" {
		nodes++
	}
	if s.Supervise {
		nodes++
	}
	if s.Sockets != 0 {
		nodes++
	}
	if s.UID != nil {
		nodes++
	}
	if s.GID != nil {
		nodes++
	}
	if s.Groups != nil {
		nodes += 1 + len(*s.Groups)
	}
	if s.Umask != nil {
		nodes++
	}
	if len(s.Rlimits) != 0 {
		nodes += 1 + 4*len(s.Rlimits) // array, then object/resource/soft/hard for each limit
	}
	return nodes <= nodeLimit && len(Encode(s)) < byteLimit
}

// Decode parses one line. A missing, null, unknown or invalid field is a protocol error.
func Decode(line []byte) (Frame, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(line, &fields); err != nil {
		return nil, err
	}
	var t string
	if raw, ok := fields["t"]; !ok || json.Unmarshal(raw, &t) != nil {
		return nil, fmt.Errorf("frame has no string t")
	}
	s, ok := shapes[t]
	if !ok {
		return nil, fmt.Errorf("unknown frame type %q", t)
	}
	allowed := map[string]bool{"t": true}
	for _, name := range s.required {
		raw, present := fields[name]
		if !present || bytes.Equal(raw, []byte("null")) {
			return nil, fmt.Errorf("%s frame lacks %s", t, name)
		}
		allowed[name] = true
	}
	for _, name := range s.optional {
		if bytes.Equal(fields[name], []byte("null")) {
			return nil, fmt.Errorf("%s frame has null %s", t, name)
		}
		allowed[name] = true
	}
	for name := range fields {
		if !allowed[name] {
			return nil, fmt.Errorf("%s frame has unknown field %s", t, name)
		}
	}
	for _, name := range []string{"supervise", "neverStarted", "lost"} {
		if raw, present := fields[name]; present && !bytes.Equal(raw, []byte("true")) {
			return nil, fmt.Errorf("%s frame %s must be true when present", t, name)
		}
	}
	if raw, present := fields["target"]; present && bytes.Equal(raw, []byte(`""`)) {
		return nil, fmt.Errorf("%s frame has an empty target", t)
	}
	if err := duplicateKey(line); err != nil {
		return nil, fmt.Errorf("%s frame: %w", t, err)
	}
	rewritten := false
	for _, name := range s.integers {
		raw, present := fields[name]
		if !present {
			continue
		}
		digits, ok := wireInteger(raw)
		if !ok {
			return nil, fmt.Errorf("%s frame: %s is not an integer from 0 to 2^53-1", t, name)
		}
		if !bytes.Equal(digits, raw) {
			fields[name], rewritten = digits, true
		}
	}
	if rewritten {
		var err error
		if line, err = json.Marshal(fields); err != nil {
			return nil, err
		}
	}
	f, err := s.decode(line)
	if err != nil {
		return nil, fmt.Errorf("%s frame: %w", t, err)
	}
	if v, ok := f.(Spawn); ok && fields["sockets"] != nil && v.Sockets == 0 {
		return nil, fmt.Errorf("spawn sockets must select at least one descriptor")
	}
	if err := validate(f); err != nil {
		return nil, fmt.Errorf("%s frame: %w", t, err)
	}
	return f, nil
}

func validSignal(n int) bool { return n >= 1 && n <= 64 }

func checkGroupCount(count int) error {
	const maxGroups = 64
	if count > maxGroups {
		return fmt.Errorf("%d supplementary groups, more than %d", count, maxGroups)
	}
	return nil
}

func validate(f Frame) error {
	id := func(id string) error {
		var raw [16]byte
		if !parseProcessID(id, raw[:]) {
			return fmt.Errorf("invalid process id")
		}
		return nil
	}
	switch v := f.(type) {
	case Hello:
		if v.Member == "" || v.Kernel == "" || v.Arch == "" || v.CPUs < 1 {
			return fmt.Errorf("member, kernel and arch must be set and cpus at least 1")
		}
	case Capacity:
		if v.Remote < 0 || v.Running < 0 || v.Routed < 0 {
			return fmt.Errorf("negative remote capacity, load or routed count")
		}
		if len(v.Members) >= maxMembers || slices.Contains(v.Members, "") {
			return fmt.Errorf("capacity names an empty member or too many members")
		}
	case Load:
		if v.Running < 0 || v.Started < 0 {
			return fmt.Errorf("negative load or started count")
		}
	case Spawn:
		// Only the root command may leave its directory to the member: an empty cwd is the member's own.
		if v.Path == "" || (v.Cwd == "" && !v.Supervise) || (v.Cwd != "" && !strings.HasPrefix(v.Cwd, "/")) {
			return fmt.Errorf("empty path, or a cwd that is not absolute")
		}
		// A root command has no root; every other process names the one it descends from.
		if v.Supervise == (v.Root != "") {
			return fmt.Errorf("root must be set exactly when supervise is not")
		}
		if v.Supervise && v.Target != "" {
			return fmt.Errorf("a root command has no target")
		}
		if v.Sockets < 0 || v.Sockets > 7 || v.Supervise && v.Sockets != 0 {
			return fmt.Errorf("invalid socket stdio mask")
		}
		if (v.Sockets&1 != 0) != (!v.Supervise && v.Stdin == StdinStream) ||
			!(v.Stdin == StdinNull || v.Stdin == StdinStream || !v.Supervise && v.Stdin == StdinEOF) {
			return fmt.Errorf("invalid stdin mode %q for this spawn", v.Stdin)
		}
		if v.Groups != nil {
			if err := checkGroupCount(len(*v.Groups)); err != nil {
				return err
			}
		}
		if v.Umask != nil && (*v.Umask < 0 || *v.Umask > 0o777) {
			return fmt.Errorf("umask %d out of range", *v.Umask)
		}
		seen := map[int]bool{}
		for _, l := range v.Rlimits {
			if l.Resource < 0 || l.Resource > 15 || seen[l.Resource] {
				return fmt.Errorf("rlimit resource %d out of range or repeated", l.Resource)
			}
			seen[l.Resource] = true
			for _, n := range []*uint64{l.Soft, l.Hard} {
				if n != nil && *n > maxLimit {
					return fmt.Errorf("rlimit %d beyond 2^53-1", *n)
				}
			}
		}
		if v.Root != "" {
			if err := id(v.Root); err != nil {
				return err
			}
		}
		return id(v.ID)
	case InEnd:
		return id(v.ID)
	case OutEnd:
		if v.FD != 1 && v.FD != 2 {
			return fmt.Errorf("fd %d is not an output", v.FD)
		}
		return id(v.ID)
	case Credit:
		if v.FD < 0 || v.FD > 2 || v.Bytes < 1 || v.Bytes > maxCredit {
			return fmt.Errorf("credit of %d bytes for fd %d", v.Bytes, v.FD)
		}
		return id(v.ID)
	case Closed:
		if v.FD != 1 && v.FD != 2 {
			return fmt.Errorf("fd %d is not 1 or 2", v.FD)
		}
		return id(v.ID)
	case Signal:
		if !validSignal(v.Signal) {
			return fmt.Errorf("signal %d out of range", v.Signal)
		}
		return id(v.ID)
	case Exit:
		set := 0
		if v.Status != nil {
			set++
			if *v.Status < 0 || *v.Status > 255 {
				return fmt.Errorf("status %d out of range", *v.Status)
			}
		}
		if v.Signal != nil {
			set++
			if !validSignal(*v.Signal) {
				return fmt.Errorf("signal %d out of range", *v.Signal)
			}
		}
		if v.Error != nil {
			set++
		}
		if set != 1 {
			return fmt.Errorf("exit needs exactly one of status, signal and error")
		}
		if v.NeverStarted && v.Error == nil || v.Lost && (v.Signal == nil || *v.Signal != 9) {
			return fmt.Errorf("invalid span exit flags")
		}
		return id(v.ID)
	case StubDone:
		return id(v.ID)
	case Skip:
		if err := id(v.Root); err != nil {
			return err
		}
		return id(v.ID)
	case Stats:
		for _, n := range []float64{v.UserMs, v.SystemMs, v.ElapsedMs, v.MaxRssKiB} {
			if n < 0 || math.IsInf(n, 0) || math.IsNaN(n) {
				return fmt.Errorf("stats must be finite and not negative")
			}
		}
		return id(v.ID)
	}
	return nil
}
