package main

import (
	"reflect"
	"strings"
	"testing"
)

func ptr[T any](v T) *T { return &v }

func TestFrameRoundTrip(t *testing.T) {
	frames := []Frame{
		Hello{Member: "a", CPUs: 5, Kernel: "6.12.120", Arch: "aarch64"},
		Capacity{Remote: 0},
		Capacity{Remote: 3},
		Spawn{ID: "a.1", Path: "/bin/sh", Argv: []string{"sh", "-c", "exit 3"}, Env: []string{}, Cwd: "/"},
		Spawn{ID: "root", Path: "/bin/sh", Argv: []string{}, Env: []string{"A=1"}, Cwd: "/work", Supervise: true},
		Spawn{ID: "root", Path: "sh", Argv: []string{"sh"}, Env: []string{}, Cwd: "", Supervise: true},
		In{ID: "x", Data: []byte{0, 1, 255}},
		In{ID: "x", Data: []byte{}},
		InEnd{ID: "x"},
		Out{ID: "x", FD: 2, Data: []byte("err\n")},
		Signal{ID: "x", Signal: 2},
		Exit{ID: "x", Status: ptr(0)},
		Exit{ID: "x", Signal: ptr(9)},
		Exit{ID: "x", Error: ptr("ENOENT")},
		Stats{ID: "x", UserMs: 1.5, SystemMs: 0, MaxRssKiB: 2048},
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
		`{"t":"hello","member":"a","cpus":5,"kernel":"k","arch":"aarch64"}`:                         Hello{"a", 5, "k", "aarch64"},
		`{"t":"spawn","id":"r","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/","supervise":true}`: Spawn{ID: "r", Path: "/bin/sh", Argv: []string{"sh"}, Env: []string{}, Cwd: "/", Supervise: true},
		`{"t":"out","id":"r","fd":1,"data":"aGk="}`:                                                 Out{ID: "r", FD: 1, Data: []byte("hi")},
		`{"t":"exit","id":"r","status":0}`:                                                          Exit{ID: "r", Status: ptr(0)},
	}
	for line, want := range cases {
		if got := string(Encode(want)); got != line {
			t.Errorf("encoded %s, want %s", got, line)
		}
	}
}

func TestFrameRejects(t *testing.T) {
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
		`{"t":"spawn","id":"r","path":"/bin/sh","argv":["sh"],"env":[],"cwd":"/","supervise":false}`,
		`{"t":"spawn","id":"r","path":"/bin/sh","argv":null,"env":[],"cwd":"/"}`,
		`{"t":"spawn","id":"r","path":"/bin/sh","argv":["sh"],"cwd":"/"}`,
		`{"t":"spawn","id":"","path":"/bin/sh","argv":[],"env":[],"cwd":"/"}`,
		`{"t":"spawn","id":"a.1","path":"/bin/sh","argv":[],"env":[],"cwd":""}`,
		`{"t":"spawn","id":"a.1","path":"/bin/sh","argv":[],"env":[],"cwd":"work"}`,
		`{"t":"spawn","id":"root","path":"/bin/sh","argv":[],"env":[],"cwd":"work","supervise":true}`,
		`{"t":"spawn","id":"r","path":"/bin/sh","argv":[1],"env":[],"cwd":"/"}`,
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
	}
	for _, line := range bad {
		if f, err := Decode([]byte(line)); err == nil {
			t.Errorf("%s decoded as %#v", line, f)
		}
	}
}

func FuzzDecode(f *testing.F) {
	for _, seed := range []string{
		`{"t":"hello","member":"a","cpus":5,"kernel":"k","arch":"aarch64"}`,
		`{"t":"spawn","id":"r","path":"/bin/sh","argv":["sh","-c","x"],"env":["A=1"],"cwd":"/","supervise":true}`,
		`{"t":"out","id":"r","fd":2,"data":"AAEC"}`,
		`{"t":"exit","id":"r","error":"x"}`,
		`{"t":"stats","id":"r","userMs":1e3,"systemMs":0.5,"maxRssKiB":10}`,
		`{"t":"capacity","remote":1}`,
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
	}
	return f
}
