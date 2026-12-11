package main

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func ptr[T any](v T) *T { return &v }

func TestSpawnWireBudget(t *testing.T) {
	base := Spawn{ID: "member.1", Root: "root", Path: "/bin/echo", Argv: []string{"echo", "<&>"},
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
	for _, s := range []Spawn{base, credentials, root} {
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

func TestFrameRoundTrip(t *testing.T) {
	frames := []Frame{
		Hello{Member: "a", CPUs: 5, Kernel: "6.12.120", Arch: "aarch64"},
		Capacity{Remote: 0},
		Capacity{Remote: 3},
		Spawn{ID: "a.1", Root: "q", Path: "/bin/sh", Argv: []string{"sh", "-c", "exit 3"}, Env: []string{}, Cwd: "/", Stdin: StdinEOF},
		Spawn{ID: "root", Path: "/bin/sh", Argv: []string{}, Env: []string{"A=1"}, Cwd: "/work", Stdin: StdinStream, Supervise: true},
		Spawn{ID: "root", Path: "sh", Argv: []string{"sh"}, Env: []string{}, Cwd: "", Stdin: StdinNull, Supervise: true},
		In{ID: "x", Data: []byte{0, 1, 255}},
		In{ID: "x", Data: []byte{}},
		InEnd{ID: "x"},
		Out{ID: "x", FD: 2, Data: []byte("err\n")},
		Signal{ID: "x", Signal: 2},
		Exit{ID: "x", Status: ptr(0)},
		Exit{ID: "x", Signal: ptr(9)},
		Exit{ID: "x", Error: ptr("ENOENT")},
		Stats{ID: "x", UserMs: 1.5, SystemMs: 0, MaxRssKiB: 2048},
		Credit{ID: "x", FD: 0, Bytes: 1},
		Credit{ID: "x", FD: 2, Bytes: maxCredit},
		Closed{ID: "x", FD: 1},
		Spawn{ID: "a.2", Root: "q", Path: "/bin/sh", Argv: []string{}, Env: []string{}, Cwd: "/", Stdin: StdinNull, UID: ptr[uint32](1), Groups: &[]uint32{}},
		Spawn{ID: "a.1", Root: "q", Path: "/bin/sh", Argv: []string{"sh"}, Env: []string{}, Cwd: "/", Stdin: StdinNull,
			UID: ptr[uint32](65534), GID: ptr[uint32](0), Groups: &[]uint32{1, 4294967295}, Umask: ptr(0o77),
			Rlimits: []Rlimit{{Resource: 7, Soft: ptr[uint64](1024), Hard: nil}, {Resource: 0, Soft: ptr[uint64](maxLimit), Hard: ptr[uint64](maxLimit)}}},
	}
	for _, f := range frames {
		line := Encode(f)
		got, err := Decode(line)
		if err != nil {
			t.Fatalf("%s: %v", line, err)
		}
		if f, ok := f.(In); ok && len(f.Data) == 0 {
			if g := got.(In); len(g.Data) != 0 || g.ID != f.ID {
				t.Fatalf("%s decoded as %#v", line, got)
			}
			continue
		}
		if !reflect.DeepEqual(got, f) {
			t.Fatalf("%s decoded as %#v, want %#v", line, got, f)
		}
	}
}

func TestFrameWireShape(t *testing.T) {
	cases := map[string]Frame{
		`{"t":"hello","member":"a","cpus":5,"kernel":"k","arch":"aarch64"}`:                                          Hello{"a", 5, "k", "aarch64"},
		`{"t":"spawn","id":"r","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/","stdin":"stream","supervise":true}`: Spawn{ID: "r", Path: "/bin/sh", Argv: []string{"sh"}, Env: []string{}, Cwd: "/", Stdin: StdinStream, Supervise: true},
		`{"t":"out","id":"r","fd":1,"data":"aGk="}`:                                                                  Out{ID: "r", FD: 1, Data: []byte("hi")},
		`{"t":"exit","id":"r","status":0}`:                                                                           Exit{ID: "r", Status: ptr(0)},
		`{"t":"credit","id":"r","fd":0,"bytes":1048576}`:                                                             Credit{ID: "r", FD: 0, Bytes: 1 << 20},
		`{"t":"closed","id":"r","fd":2}`:                                                                             Closed{ID: "r", FD: 2},
		`{"t":"spawn","id":"r","root":"q","path":"/x","argv":[],"env":[],"cwd":"/","stdin":"eof-pipe","uid":5,"umask":18,"rlimits":[{"resource":7,"soft":null,"hard":9}]}`: Spawn{
			ID: "r", Root: "q", Path: "/x", Argv: []string{}, Env: []string{}, Cwd: "/", Stdin: StdinEOF, UID: ptr[uint32](5), Umask: ptr(18),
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
		`{"t":"capacity","remote":-1}`,
		`{"t":"capacity","remote":null}`,
		`{"t":"spawn","id":"r","root":"q","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/"}`,
		`{"t":"spawn","id":"r","root":"q","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/","stdin":"stream"}`,
		`{"t":"spawn","id":"r","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/","stdin":"eof-pipe","supervise":true}`,
		`{"t":"spawn","id":"r","root":"q","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/","stdin":null}`,
		withStdin(`{"t":"spawn","id":"r","root":"q","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/","supervise":false}`),
		withStdin(`{"t":"spawn","id":"r","root":"q","path":"/bin/sh","argv":null,"env":[],"cwd":"/"}`),
		withStdin(`{"t":"spawn","id":"r","root":"q","path":"/bin/sh","argv":["sh"],"cwd":"/"}`),
		withStdin(`{"t":"spawn","id":"","root":"q","path":"/bin/sh","argv":[],"env":[],"cwd":"/"}`),
		withStdin(`{"t":"spawn","id":"a.1","root":"q","path":"/bin/sh","argv":[],"env":[],"cwd":""}`),
		withStdin(`{"t":"spawn","id":"a.1","root":"q","path":"/bin/sh","argv":[],"env":[],"cwd":"work"}`),
		withStdin(`{"t":"spawn","id":"root","path":"/bin/sh","argv":[],"env":[],"cwd":"work","supervise":true}`),
		withStdin(`{"t":"spawn","id":"r","root":"q","path":"/bin/sh","argv":[1],"env":[],"cwd":"/"}`),
		withStdin(`{"t":"spawn","id":"r","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/"}`),
		withStdin(`{"t":"spawn","id":"r","root":"","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/"}`),
		withStdin(`{"t":"spawn","id":"r","root":null,"path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/"}`),
		withStdin(`{"t":"spawn","id":"r","root":"q","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/","supervise":true}`),
		`{"t":"in","id":"r","data":"not base64!"}`,
		`{"t":"out","id":"r","fd":0,"data":""}`,
		`{"t":"out","id":"r","fd":3,"data":""}`,
		`{"t":"signal","id":"r","signal":0}`,
		`{"t":"signal","id":"r","signal":65}`,
		`{"t":"exit","id":"r"}`,
		`{"t":"exit","id":"r","status":0,"signal":9}`,
		`{"t":"exit","id":"r","status":256}`,
		`{"t":"exit","id":"r","status":null}`,
		`{"t":"stats","id":"r","userMs":-1,"systemMs":0,"maxRssKiB":0}`,
		`{"t":"in-end","id":"r"} trailing`,
		`{"t":"credit","id":"r","fd":0,"bytes":0}`,
		`{"t":"credit","id":"r","fd":3,"bytes":1}`,
		`{"t":"credit","id":"r","fd":1,"bytes":2147483648}`,
		`{"t":"credit","id":"r","fd":1,"bytes":1.5}`,
		`{"t":"credit","id":"r","fd":1}`,
		`{"t":"closed","id":"r","fd":0}`,
		`{"t":"closed","id":"","fd":1}`,
		withStdin(`{"t":"spawn","id":"r","root":"q","path":"/x","argv":[],"env":[],"cwd":"/","uid":-1}`),
		withStdin(`{"t":"spawn","id":"r","root":"q","path":"/x","argv":[],"env":[],"cwd":"/","uid":4294967296}`),
		withStdin(`{"t":"spawn","id":"r","root":"q","path":"/x","argv":[],"env":[],"cwd":"/","gid":null}`),
		withStdin(`{"t":"spawn","id":"r","root":"q","path":"/x","argv":[],"env":[],"cwd":"/","umask":512}`),
		withStdin(`{"t":"spawn","id":"r","root":"q","path":"/x","argv":[],"env":[],"cwd":"/","groups":[-1]}`),
		withStdin(`{"t":"spawn","id":"r","root":"q","path":"/x","argv":[],"env":[],"cwd":"/","rlimits":[{"resource":16,"soft":1,"hard":1}]}`),
		withStdin(`{"t":"spawn","id":"r","root":"q","path":"/x","argv":[],"env":[],"cwd":"/","rlimits":[{"resource":1,"soft":1,"hard":1},{"resource":1,"soft":1,"hard":1}]}`),
		withStdin(`{"t":"spawn","id":"r","root":"q","path":"/x","argv":[],"env":[],"cwd":"/","rlimits":[{"resource":1,"soft":1}]}`),
		withStdin(`{"t":"spawn","id":"r","root":"q","path":"/x","argv":[],"env":[],"cwd":"/","rlimits":[{"resource":1,"soft":1,"hard":1,"x":1}]}`),
		withStdin(`{"t":"spawn","id":"r","root":"q","path":"/x","argv":[],"env":[],"cwd":"/","rlimits":[{"resource":1,"soft":9007199254740992,"hard":null}]}`),
	}
	for _, line := range bad {
		if f, err := Decode([]byte(line)); err == nil {
			t.Errorf("%s decoded as %#v", line, f)
		}
	}
}

func TestFrameSizeLimits(t *testing.T) {
	if _, err := Decode(Encode(Out{ID: "r", FD: 1, Data: make([]byte, maxData)})); err != nil {
		t.Errorf("64 KiB of data: %v", err)
	}
	for _, f := range []Frame{Out{ID: "r", FD: 1, Data: make([]byte, maxData+1)}, In{ID: "r", Data: make([]byte, maxData+1)}} {
		if _, err := Decode(Encode(f)); err == nil {
			t.Errorf("%s with one byte past 64 KiB decoded", f.kind())
		}
	}
	// A line of exactly maxLine bytes, newline included, is read; one byte more is a protocol error.
	frame := func(size int) string {
		head := `{"t":"exit","id":"`
		return head + strings.Repeat("x", size-len(head)-len(`","status":0}`)-1) + `","status":0}` + "\n"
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
		`{"t":"spawn","id":"r","path":"/bin/sh","argv":["sh","-c","x"],"env":["A=1"],"cwd":"/","stdin":"stream","supervise":true}`,
		`{"t":"out","id":"r","fd":2,"data":"AAEC"}`,
		`{"t":"exit","id":"r","error":"x"}`,
		`{"t":"stats","id":"r","userMs":1e3,"systemMs":0.5,"maxRssKiB":10}`,
		`{"t":"capacity","remote":1}`,
		`{"t":"credit","id":"r","fd":1,"bytes":65536}`,
		`{"t":"spawn","id":"r","root":"q","path":"/x","argv":[],"env":[],"cwd":"/","stdin":"null-device","groups":[],"rlimits":[{"resource":7,"soft":null,"hard":3}]}`,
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

// normalize treats empty and absent byte payloads alike, as base64 does.
func normalize(f Frame) Frame {
	switch v := f.(type) {
	case In:
		if len(v.Data) == 0 {
			v.Data = nil
		}
		return v
	case Out:
		if len(v.Data) == 0 {
			v.Data = nil
		}
		return v
	case Spawn:
		if len(v.Rlimits) == 0 {
			v.Rlimits = nil
		}
		return v
	}
	return f
}
