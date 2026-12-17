package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"reflect"
	"strings"
	"testing"
)

const wireProcessID = "00112233-4455-6677-8899-aabbccddeeff"
const wireOtherID = "fedcba98-7654-3210-0123-456789abcdef"

func wireFrames(t *testing.T, frames ...Frame) []byte {
	t.Helper()
	box := newOutbox[Frame]()
	for _, f := range frames {
		box.push(f)
	}
	box.close()
	var wire bytes.Buffer
	if err := frameWriter(box, &wire); err != nil {
		t.Fatal(err)
	}
	return wire.Bytes()
}

func ptr[T any](v T) *T { return &v }

func TestSpawnWireBudget(t *testing.T) {
	base := Spawn{ID: wireProcessID, Root: "root", Path: "/bin/echo", Argv: []string{"echo", "<&>"},
		Env: []string{"A=one", "B=two"}, Cwd: "/", Stdin: StdinNull}
	credentials := base
	credentials.UID, credentials.GID, credentials.Umask = ptr[uint32](1), ptr[uint32](2), ptr(0o27)
	credentials.Groups = &[]uint32{3, 4}
	credentials.Rlimits = []Rlimit{{Resource: 7, Soft: ptr[uint64](1024), Hard: nil}}
	root := base
	root.Root, root.Supervise = "", true
	var count func(any) int
	count = func(value any) int {
		n := 1
		switch v := value.(type) {
		case map[string]any:
			for _, child := range v {
				n += count(child)
			}
		case []any:
			for _, child := range v {
				n += count(child)
			}
		}
		return n
	}
	pinned := base
	pinned.Target = "b"
	for _, s := range []Spawn{base, credentials, root, pinned} {
		line := Encode(s)
		var value any
		if err := json.Unmarshal(line, &value); err != nil {
			t.Fatal(err)
		}
		nodes := count(value)
		// Small ordinary frames exercise exact thresholds without allocating a full-size rejected frame.
		if !spawnFitsWire(s, len(line)+1, nodes) {
			t.Fatalf("frame at both limits was rejected: %s", line)
		}
		if spawnFitsWire(s, len(line), nodes) {
			t.Fatal("the byte budget did not reserve the newline")
		}
		if spawnFitsWire(s, len(line)+1, nodes-1) {
			t.Fatal("the node budget omitted a JSON value or container")
		}
	}
}

// The vectors in testdata/load-frames.json are read by packages/contract/test/span.test.ts too. Both codecs accept the
// same lines and refuse the same lines: an integer field takes any spelling of an integer from 0 to 2^53-1, and a
// repeated field is refused wherever it is.
func TestControlIntegerVectorsAgreeWithTheTypeScriptCodec(t *testing.T) {
	data, err := os.ReadFile("testdata/load-frames.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors []struct {
		Line   string
		Accept bool
		Frame  map[string]any
		Why    string
	}
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	for _, v := range vectors {
		f, err := Decode([]byte(v.Line))
		if !v.Accept {
			if err == nil {
				t.Errorf("accepted %s (%s)", v.Line, v.Why)
			}
			continue
		}
		if err != nil {
			t.Errorf("refused %s: %v", v.Line, err)
			continue
		}
		var got map[string]any
		if err := json.Unmarshal(Encode(f), &got); err != nil || !reflect.DeepEqual(got, v.Frame) {
			t.Errorf("%s decoded as %s, want %v", v.Line, Encode(f), v.Frame)
		}
	}
	if len(vectors) < 50 {
		t.Fatalf("only %d vectors", len(vectors))
	}
}

func TestFrameRoundTrip(t *testing.T) {
	frames := []Frame{
		Hello{Member: "a", CPUs: 5, Kernel: "6.12.120", Arch: "aarch64"},
		Capacity{Remote: 3, Running: 2, Routed: 5, Members: []string{"b", "c"}},
		Capacity{Members: []string{}},
		Load{Running: 7, Started: 3},
		Spawn{ID: wireProcessID, Root: wireOtherID, Target: "b", Path: "/bin/sh", Argv: []string{"sh"}, Env: []string{"FABRIC_SPAN_TARGET=b"}, Cwd: "/", Stdin: StdinNull},
		Spawn{ID: wireProcessID, Root: wireOtherID, Path: "/bin/sh", Argv: []string{"sh", "-c", "exit 3"}, Env: []string{}, Cwd: "/", Stdin: StdinEOF},
		Spawn{ID: wireProcessID, Path: "/bin/sh", Argv: []string{}, Env: []string{"A=1"}, Cwd: "/work", Stdin: StdinStream, Supervise: true},
		Spawn{ID: wireProcessID, Path: "sh", Argv: []string{"sh"}, Env: []string{}, Cwd: "", Stdin: StdinNull, Supervise: true},
		InEnd{ID: wireProcessID},
		Signal{ID: wireProcessID, Signal: 2},
		Exit{ID: wireProcessID, Status: ptr(0)},
		Exit{ID: wireProcessID, Signal: ptr(9)},
		Exit{ID: wireProcessID, Error: ptr("ENOENT")},
		Stats{ID: wireProcessID, UserMs: 1.5, SystemMs: 0, ElapsedMs: 2.75, MaxRssKiB: 2048},
		Credit{ID: wireProcessID, FD: 0, Bytes: 1},
		Credit{ID: wireProcessID, FD: 2, Bytes: maxCredit},
		Closed{ID: wireProcessID, FD: 1},
		Spawn{ID: wireProcessID, Root: wireOtherID, Path: "/bin/sh", Argv: []string{}, Env: []string{}, Cwd: "/", Stdin: StdinNull, UID: ptr[uint32](1), Groups: &[]uint32{}},
		Spawn{ID: wireProcessID, Root: wireOtherID, Path: "/bin/sh", Argv: []string{"sh"}, Env: []string{}, Cwd: "/", Stdin: StdinNull,
			UID: ptr[uint32](65534), GID: ptr[uint32](0), Groups: &[]uint32{1, 4294967295}, Umask: ptr(0o77),
			Rlimits: []Rlimit{{Resource: 7, Soft: ptr[uint64](1024), Hard: nil}, {Resource: 0, Soft: ptr[uint64](maxLimit), Hard: ptr[uint64](maxLimit)}}},
	}
	for _, f := range frames {
		line := Encode(f)
		got, err := Decode(line)
		if err != nil {
			t.Fatalf("%s: %v", line, err)
		}
		if !reflect.DeepEqual(got, f) {
			t.Fatalf("%s decoded as %#v, want %#v", line, got, f)
		}
	}
}

func TestFrameWireShape(t *testing.T) {
	cases := map[string]Frame{
		`{"t":"hello","member":"a","cpus":5,"kernel":"k","arch":"aarch64"}`:  Hello{"a", 5, "k", "aarch64"},
		`{"t":"capacity","remote":3,"running":2,"routed":5,"members":["b"]}`: Capacity{Remote: 3, Running: 2, Routed: 5, Members: []string{"b"}},
		// A frame built without names still carries the list every decoder requires.
		`{"t":"capacity","remote":3,"running":0,"routed":0,"members":[]}`: Capacity{Remote: 3, Members: []string{}},
		`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","target":"b","path":"/x","argv":["x"],"env":[],"cwd":"/","stdin":"null-device"}`: Spawn{
			ID: wireProcessID, Root: wireOtherID, Target: "b", Path: "/x", Argv: []string{"x"}, Env: []string{}, Cwd: "/", Stdin: StdinNull},
		`{"t":"load","running":7,"started":3}`: Load{Running: 7, Started: 3},
		`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/","stdin":"stream","supervise":true}`: Spawn{ID: wireProcessID, Path: "/bin/sh", Argv: []string{"sh"}, Env: []string{}, Cwd: "/", Stdin: StdinStream, Supervise: true},
		`{"t":"exit","id":"00112233-4455-6677-8899-aabbccddeeff","status":0}`:                                                                           Exit{ID: wireProcessID, Status: ptr(0)},
		`{"t":"credit","id":"00112233-4455-6677-8899-aabbccddeeff","fd":0,"bytes":1048576}`:                                                             Credit{ID: wireProcessID, FD: 0, Bytes: 1 << 20},
		`{"t":"closed","id":"00112233-4455-6677-8899-aabbccddeeff","fd":2}`:                                                                             Closed{ID: wireProcessID, FD: 2},
		`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/x","argv":[],"env":[],"cwd":"/","stdin":"eof-pipe","uid":5,"umask":18,"rlimits":[{"resource":7,"soft":null,"hard":9}]}`: Spawn{
			ID: wireProcessID, Root: wireOtherID, Path: "/x", Argv: []string{}, Env: []string{}, Cwd: "/", Stdin: StdinEOF, UID: ptr[uint32](5), Umask: ptr(18),
			Rlimits: []Rlimit{{Resource: 7, Hard: ptr[uint64](9)}}},
	}
	for line, want := range cases {
		if got := string(Encode(want)); got != line {
			t.Errorf("encoded %s, want %s", got, line)
		}
	}
}

func TestFrameRejects(t *testing.T) {
	// Keep other invalid spawn cases checking the intended field, not the required stdin field.
	withStdin := func(line string) string {
		return strings.Replace(line, `"cwd":`, `"stdin":"null-device","cwd":`, 1)
	}
	bad := []string{
		``,
		`[]`,
		`{"member":"a"}`,
		`{"t":1}`,
		`{"t":"nope"}`,
		`{"t":"hello","member":"a","cpus":0,"kernel":"k","arch":"a"}`,
		`{"t":"hello","member":"a","cpus":1.5,"kernel":"k","arch":"a"}`,
		`{"t":"hello","member":"","cpus":1,"kernel":"k","arch":"a"}`,
		`{"t":"hello","member":"a","cpus":1,"kernel":"k"}`,
		`{"t":"hello","member":"a","cpus":1,"kernel":"k","arch":"a","extra":1}`,
		`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/"}`,
		`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/","stdin":"stream"}`,
		`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/","stdin":"eof-pipe","supervise":true}`,
		`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/","stdin":null}`,
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/","supervise":false}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/bin/sh","argv":null,"env":[],"cwd":"/"}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/bin/sh","argv":["sh"],"cwd":"/"}`),
		withStdin(`{"t":"spawn","id":"","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/bin/sh","argv":[],"env":[],"cwd":"/"}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/bin/sh","argv":[],"env":[],"cwd":""}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/bin/sh","argv":[],"env":[],"cwd":"work"}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","path":"/bin/sh","argv":[],"env":[],"cwd":"work","supervise":true}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/bin/sh","argv":[1],"env":[],"cwd":"/"}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/"}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/"}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":null,"path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/"}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/","supervise":true}`),
		`{"t":"in","id":"00112233-4455-6677-8899-aabbccddeeff","data":"aGk="}`,
		`{"t":"signal","id":"00112233-4455-6677-8899-aabbccddeeff","signal":0}`,
		`{"t":"signal","id":"00112233-4455-6677-8899-aabbccddeeff","signal":65}`,
		`{"t":"exit","id":"00112233-4455-6677-8899-aabbccddeeff"}`,
		`{"t":"exit","id":"00112233-4455-6677-8899-aabbccddeeff","status":0,"signal":9}`,
		`{"t":"exit","id":"00112233-4455-6677-8899-aabbccddeeff","status":256}`,
		`{"t":"exit","id":"00112233-4455-6677-8899-aabbccddeeff","status":null}`,
		`{"t":"stats","id":"00112233-4455-6677-8899-aabbccddeeff","userMs":-1,"systemMs":0,"elapsedMs":0,"maxRssKiB":0}`,
		`{"t":"stats","id":"00112233-4455-6677-8899-aabbccddeeff","userMs":1,"systemMs":0,"elapsedMs":-1,"maxRssKiB":0}`,
		`{"t":"in-end","id":"00112233-4455-6677-8899-aabbccddeeff"} trailing`,
		`{"t":"credit","id":"00112233-4455-6677-8899-aabbccddeeff","fd":0,"bytes":0}`,
		`{"t":"credit","id":"00112233-4455-6677-8899-aabbccddeeff","fd":3,"bytes":1}`,
		`{"t":"credit","id":"00112233-4455-6677-8899-aabbccddeeff","fd":1,"bytes":2147483648}`,
		`{"t":"credit","id":"00112233-4455-6677-8899-aabbccddeeff","fd":1,"bytes":1.5}`,
		`{"t":"credit","id":"00112233-4455-6677-8899-aabbccddeeff","fd":1}`,
		`{"t":"closed","id":"00112233-4455-6677-8899-aabbccddeeff","fd":0}`,
		`{"t":"closed","id":"","fd":1}`,
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/x","argv":[],"env":[],"cwd":"/","uid":-1}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/x","argv":[],"env":[],"cwd":"/","uid":4294967296}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/x","argv":[],"env":[],"cwd":"/","gid":null}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/x","argv":[],"env":[],"cwd":"/","umask":512}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/x","argv":[],"env":[],"cwd":"/","groups":[-1]}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/x","argv":[],"env":[],"cwd":"/","rlimits":[{"resource":16,"soft":1,"hard":1}]}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/x","argv":[],"env":[],"cwd":"/","rlimits":[{"resource":1,"soft":1,"hard":1},{"resource":1,"soft":1,"hard":1}]}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/x","argv":[],"env":[],"cwd":"/","rlimits":[{"resource":1,"soft":1}]}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/x","argv":[],"env":[],"cwd":"/","rlimits":[{"resource":1,"soft":1,"hard":1,"x":1}]}`),
		withStdin(`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/x","argv":[],"env":[],"cwd":"/","rlimits":[{"resource":1,"soft":9007199254740992,"hard":null}]}`),
	}
	for _, line := range bad {
		if f, err := Decode([]byte(line)); err == nil {
			t.Errorf("%s decoded as %#v", line, f)
		}
	}
}

func TestDataFramesRoundTrip(t *testing.T) {
	data := make([]byte, maxData)
	for i := range data {
		data[i] = byte(i)
	}
	want := []Frame{In{ID: wireProcessID, Data: data[:256]}, Out{ID: wireOtherID, FD: 1, Data: data},
		Out{ID: wireProcessID, FD: 2, Data: data[:1]}, InEnd{ID: wireProcessID}}
	wire := wireFrames(t, want...)
	if got := hex.EncodeToString(wire[:dataHeaderBytes]); got != "00000001000000112233445566778899aabbccddeeff" {
		t.Fatalf("wire header %s", got)
	}
	for _, limit := range []int{1, 5, 6, dataHeaderBytes, len(wire)} {
		var got []Frame
		r := shortFrameReader{bytes.NewReader(wire), limit}
		if err := frameReader(r, func(f Frame) { got = append(got, f) }); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("fragment size %d changed process ID, descriptor or payload", limit)
		}
	}
	for _, limit := range []int{1, dataHeaderBytes - 1, dataHeaderBytes, dataHeaderBytes + 255} {
		if err := frameReader(bytes.NewReader(wire[:limit]), func(Frame) { t.Fatal("partial frame delivered") }); err == nil {
			t.Fatalf("truncated data frame with %d bytes accepted", limit)
		}
	}
}

type shortFrameReader struct {
	source io.Reader
	limit  int
}

func (r shortFrameReader) Read(p []byte) (int, error) {
	return r.source.Read(p[:min(len(p), r.limit)])
}

func TestFrameSizeLimits(t *testing.T) {
	for _, header := range [][]byte{
		{0, 3, 1, 0, 0, 0}, {0, 0, 0, 0, 0, 0}, {0, 2, 1, 0, 1, 0},
	} {
		frame := append(header, make([]byte, 16)...)
		if err := frameReader(bytes.NewReader(frame), func(Frame) { t.Fatal("invalid data delivered") }); err == nil {
			t.Fatalf("accepted data header %x", header)
		}
	}
	if _, err := encodeDataHeader(wireProcessID, 0, make([]byte, maxData+1)); err == nil {
		t.Fatal("encoded more than 64 KiB")
	}
	if _, err := encodeDataHeader("bad-id", 0, []byte("a")); err == nil {
		t.Fatal("encoded an invalid process ID")
	}
	// A control line's limit includes its newline.
	control := string(Encode(InEnd{ID: wireProcessID}))
	frame := func(size int) string {
		return control + strings.Repeat(" ", size-len(control)-1) + "\n"
	}
	var got []Frame
	if err := frameReader(strings.NewReader(frame(maxLine)), func(f Frame) { got = append(got, f) }); err != nil || len(got) != 1 {
		t.Errorf("a line of %d bytes: %v, %d frames", maxLine, err, len(got))
	}
	if err := frameReader(strings.NewReader(frame(maxLine+1)), func(Frame) {}); err == nil {
		t.Errorf("a line of %d bytes was read", maxLine+1)
	}
}

func FuzzDecode(f *testing.F) {
	for _, seed := range []string{
		`{"t":"hello","member":"a","cpus":5,"kernel":"k","arch":"aarch64"}`,
		`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","path":"/bin/sh","argv":["sh","-c","x"],"env":["A=1"],"cwd":"/","stdin":"stream","supervise":true}`,
		`{"t":"exit","id":"00112233-4455-6677-8899-aabbccddeeff","error":"x"}`,
		`{"t":"stats","id":"00112233-4455-6677-8899-aabbccddeeff","userMs":1e3,"systemMs":0.5,"elapsedMs":1e3,"maxRssKiB":10}`,
		`{"t":"credit","id":"00112233-4455-6677-8899-aabbccddeeff","fd":1,"bytes":65536}`,
		`{"t":"spawn","id":"00112233-4455-6677-8899-aabbccddeeff","root":"fedcba98-7654-3210-0123-456789abcdef","path":"/x","argv":[],"env":[],"cwd":"/","stdin":"null-device","groups":[],"rlimits":[{"resource":7,"soft":null,"hard":3}]}`,
	} {
		f.Add([]byte(seed))
	}
	f.Fuzz(func(t *testing.T, line []byte) {
		frame, err := Decode(line)
		if err != nil {
			return
		}
		again, err := Decode(Encode(frame))
		if err != nil {
			t.Fatalf("re-encoded %s does not decode: %v", Encode(frame), err)
		}
		if !reflect.DeepEqual(normalize(frame), normalize(again)) {
			t.Fatalf("%#v became %#v", frame, again)
		}
		if strings.ContainsRune(string(Encode(frame)), '\n') {
			t.Fatalf("encoded frame contains a newline")
		}
	})
}

// normalize treats an empty limits list as absent, as the control encoder does.
func normalize(f Frame) Frame {
	if spawn, ok := f.(Spawn); ok && len(spawn.Rlimits) == 0 {
		spawn.Rlimits = nil
		return spawn
	}
	return f
}
