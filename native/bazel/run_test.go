package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"

	repb "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

const fakeRunJobID = "e038c780-83c8-4324-bdde-d715a3aea5c1"

func runFixture(t *testing.T) (*server, *repb.Action, *repb.Command, string) {
	t.Helper()
	dir := t.TempDir()
	trace := filepath.Join(dir, "trace")
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("FABRIC_RUN_TEST_BINARY", binary)
	t.Setenv("FABRIC_RUN_TEST_TRACE", trace)
	fabric := filepath.Join(dir, "fabric")
	script := "#!/bin/sh\nexec \"$FABRIC_RUN_TEST_BINARY\" -test.run='^TestFakeFabricForRun$' -- \"$@\"\n"
	if err := os.WriteFile(fabric, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	s := &server{root: dir, fabric: fabric, args: []string{"--root", "/guest.tar", "--platform", "linux/arm64", "--cpus", "2"}}
	store := func(m proto.Message) *repb.Digest {
		t.Helper()
		data, err := proto.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		digest, err := s.put(data)
		if err != nil {
			t.Fatal(err)
		}
		return digest
	}
	input, err := s.put([]byte("cas input"))
	if err != nil {
		t.Fatal(err)
	}
	work := store(&repb.Directory{Files: []*repb.FileNode{{Name: "input.txt", Digest: input}}})
	root := store(&repb.Directory{Directories: []*repb.DirectoryNode{{Name: "work", Digest: work}}})
	command := &repb.Command{
		Arguments:            []string{"/guest-tool", "--literal", "space $(ignored)", ""},
		EnvironmentVariables: []*repb.Command_EnvironmentVariable{{Name: "-KEY", Value: "has = and spaces"}},
		OutputPaths:          []string{"out/nested/result.txt"},
		WorkingDirectory:     "work",
	}
	return s, &repb.Action{InputRootDigest: root}, command, trace
}

const registeredRecord = `{"type":"registered","id":"` + fakeRunJobID + `"}` + "\n"

func settledRecord(fields string, stdoutClipped bool) string {
	return fmt.Sprintf(`{"type":"settled","id":%q,%s,"provider":"peer","backend":"native-vm","clipped":{"stdout":%t,"stderr":false}}`+"\n", fakeRunJobID, fields, stdoutClipped)
}

func TestRunFabricAction(t *testing.T) {
	for _, tc := range []struct {
		name       string
		cliExit    int
		settled    string
		jobFields  string
		statusCode codes.Code
	}{
		{"success", 0, `"state":"succeeded","exitCode":0`, `"state":"succeeded","exitCode":0,"finished":42`, codes.OK},
		{"failed guest", 7, `"state":"failed","exitCode":7`, `"state":"failed","exitCode":7,"finished":42`, codes.OK},
		{"lost guest", 1, `"state":"lost"`, `"state":"lost","finished":42,"problem":"peer disconnected"`, codes.Internal},
		{"unknown guest", 0, `"state":"unknown"`, `"state":"unknown","finished":42`, codes.Internal},
		{"killed guest", 1, `"state":"killed"`, `"state":"killed","finished":42`, codes.Internal},
		{"refused guest", 1, `"state":"refused"`, `"state":"refused","finished":42`, codes.FailedPrecondition},
		{"queued guest", 1, `"state":"queued"`, `"state":"queued","finished":42`, codes.Unavailable},
		{"unconfirmed failure", 1, `"state":"failed"`, `"state":"failed","finished":42`, codes.Internal},
		{"unfinished job", 0, `"state":"succeeded","exitCode":0`, `"state":"succeeded","exitCode":0`, codes.Internal},
		{"inconsistent exit", 1, `"state":"failed","exitCode":7`, `"state":"failed","exitCode":7,"finished":42`, codes.Internal},
		{"action cleanup failed", 1, `"state":"failed","exitCode":1`, `"state":"failed","exitCode":1,"finished":42,"problem":"export cleanup failed"`, codes.Internal},
		{"truncated guest output", 0, `"state":"succeeded","exitCode":0`, `"state":"succeeded","exitCode":0,"finished":42`, codes.ResourceExhausted},
		{"history disagrees with settlement", 0, `"state":"succeeded","exitCode":0`, `"state":"failed","exitCode":0,"finished":42`, codes.Internal},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, action, command, trace := runFixture(t)
			t.Setenv("FABRIC_RUN_TEST_EXIT", strconv.Itoa(tc.cliExit))
			t.Setenv("FABRIC_RUN_TEST_JOB", fmt.Sprintf(`{"id":%q,%s}`, fakeRunJobID, tc.jobFields))
			t.Setenv("FABRIC_RUN_TEST_RECORD", registeredRecord+settledRecord(tc.settled, tc.statusCode == codes.ResourceExhausted))
			result, err := s.run(t.Context(), action, command)
			if status.Code(err) != tc.statusCode {
				t.Fatalf("run status = %v, want %v", err, tc.statusCode)
			}
			assertRunTrace(t, trace, "inspect")
			if tc.statusCode != codes.OK {
				if result != nil {
					t.Fatalf("unconfirmed result = %v", result)
				}
				return
			}
			if result.ExitCode != int32(tc.cliExit) || len(result.OutputFiles) != 1 || result.OutputFiles[0].Path != "out/nested/result.txt" {
				t.Fatalf("unexpected action result: %v", result)
			}
			for _, blob := range []struct {
				digest *repb.Digest
				want   []byte
			}{
				{result.OutputFiles[0].Digest, []byte("cas input, guest output")},
				{result.StdoutDigest, []byte{0xff, 0, 'o'}},
				{result.StderrDigest, []byte{0xff, 0, 'e'}},
			} {
				data, err := s.get(blob.digest)
				if err != nil || !bytes.Equal(data, blob.want) {
					t.Fatalf("CAS blob = %v, %v, want %v", data, err, blob.want)
				}
			}
		})
	}
}

func TestRunReadsOnlyTheJobRecord(t *testing.T) {
	succeeded := settledRecord(`"state":"succeeded","exitCode":0`, false)
	for _, tc := range []struct {
		name, report, record string
		want                 codes.Code
	}{
		{"reworded report", "Job registered as something else entirely\nfabric: The provider truncated the captured output.\n", registeredRecord + succeeded, codes.OK},
		{"empty report", "", registeredRecord + succeeded, codes.OK},
		{"old report without record", "fabric: job " + fakeRunJobID + " · guest · /x mounted read-write at /workspace\n", "", codes.Internal},
		{"missing settlement", "", registeredRecord, codes.Internal},
		{"settlement first", "", succeeded + registeredRecord, codes.Internal},
		{"unterminated settlement", "", registeredRecord + strings.TrimSuffix(succeeded, "\n"), codes.Internal},
		{"malformed JSON", "", registeredRecord + "{\"type\":\"settled\"\n", codes.Internal},
		{"trailing delimiter", "", registeredRecord + strings.TrimSuffix(succeeded, "\n") + "]\n", codes.Internal},
		{"invalid UTF-8", "", registeredRecord + strings.Replace(succeeded, "peer", "\xff", 1), codes.Internal},
		{"unknown field", "", registeredRecord + strings.Replace(succeeded, `"type"`, `"extra":1,"type"`, 1), codes.Internal},
		{"settles another job", "", registeredRecord + strings.Replace(succeeded, fakeRunJobID, "00000000-0000-0000-0000-000000000000", 1), codes.Internal},
		{"exit code on refusal", "", registeredRecord + settledRecord(`"state":"refused","exitCode":1`, false), codes.Internal},
		{"success without exit", "", registeredRecord + settledRecord(`"state":"succeeded"`, false), codes.Internal},
		{"unknown state", "", registeredRecord + settledRecord(`"state":"finished","exitCode":0`, false), codes.Internal},
		{"missing clipped", "", registeredRecord + `{"type":"settled","id":"` + fakeRunJobID + `","state":"succeeded","exitCode":0}` + "\n", codes.Internal},
		{"third record", "", registeredRecord + succeeded + succeeded, codes.Internal},
		{"oversized line", "", registeredRecord + strings.Replace(succeeded, `"peer"`, `"`+strings.Repeat("p", recordLineLimit)+`"`, 1), codes.Internal},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, action, command, _ := runFixture(t)
			t.Setenv("FABRIC_RUN_TEST_EXIT", "0")
			t.Setenv("FABRIC_RUN_TEST_JOB", fmt.Sprintf(`{"id":%q,"state":"succeeded","exitCode":0,"finished":42}`, fakeRunJobID))
			t.Setenv("FABRIC_RUN_TEST_REPORT", tc.report)
			t.Setenv("FABRIC_RUN_TEST_RECORD", tc.record)
			result, err := s.run(t.Context(), action, command)
			if status.Code(err) != tc.want {
				t.Fatalf("run status = %v, want %v", err, tc.want)
			}
			if tc.want != codes.OK && result != nil {
				t.Fatalf("unconfirmed result = %v", result)
			}
		})
	}
}

func TestRunRejectsInvalidPathsBeforeCallingFabric(t *testing.T) {
	for _, tc := range []struct {
		working, output string
		want            codes.Code
	}{
		{"work/../work", "out/result.txt", codes.InvalidArgument},
		{"work", "../outside", codes.InvalidArgument},
		{"work", "/absolute", codes.InvalidArgument},
		{"missing", "out/result.txt", codes.FailedPrecondition},
	} {
		s, action, command, trace := runFixture(t)
		command.WorkingDirectory = tc.working
		command.OutputPaths = []string{tc.output}
		_, err := s.run(t.Context(), action, command)
		if status.Code(err) != tc.want {
			t.Fatalf("run status for %q, %q = %v, want %v", tc.working, tc.output, err, tc.want)
		}
		if _, err := os.Stat(trace); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("fake Fabric ran: %v", err)
		}
	}
}

func TestRunCancellationLetsFabricCleanUp(t *testing.T) {
	s, action, command, trace := runFixture(t)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	t.Setenv("FABRIC_RUN_TEST_CANCEL", listener.Addr().String())
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	ready := make(chan error, 1)
	go func() {
		conn, err := listener.Accept()
		if err == nil {
			defer conn.Close()
			var marker [1]byte
			_, err = io.ReadFull(conn, marker[:])
		}
		ready <- err
	}()
	done := make(chan error, 1)
	go func() {
		_, err := s.run(ctx, action, command)
		done <- err
	}()
	select {
	case err := <-ready:
		if err != nil {
			t.Fatal(err)
		}
	case err := <-done:
		t.Fatalf("Fabric exited before readiness: %v", err)
	}
	cancel()
	if err := <-done; status.Code(err) != codes.Canceled {
		t.Fatalf("run status = %v, want cancelled", err)
	}
	assertRunTrace(t, trace, "terminated")
}

func assertRunTrace(t *testing.T, trace, last string) {
	t.Helper()
	data, err := os.ReadFile(trace)
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(string(data), "\n")
	if len(parts) != 4 || parts[0] != "run" || parts[2] != last || parts[3] != "" {
		t.Fatalf("unexpected fake Fabric trace %q", data)
	}
	if _, err := os.Stat(filepath.Dir(parts[1])); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("action scratch survived: %v", err)
	}
}

func TestFakeFabricForRun(t *testing.T) {
	trace := os.Getenv("FABRIC_RUN_TEST_TRACE")
	if trace == "" {
		return
	}
	i := slices.Index(os.Args, "--")
	if i < 0 || i+1 >= len(os.Args) {
		t.Fatal("missing Fabric invocation")
	}
	args := os.Args[i+1:]
	appendTrace := func(line string) {
		t.Helper()
		f, err := os.OpenFile(trace, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		_, err = f.WriteString(line + "\n")
		if closeErr := f.Close(); err != nil || closeErr != nil {
			t.Fatalf("write trace: %v %v", err, closeErr)
		}
	}
	if args[0] == "inspect" {
		if !slices.Equal(args, []string{"inspect", fakeRunJobID, "--json"}) {
			t.Fatalf("inspect args = %q", args)
		}
		appendTrace("inspect")
		fmt.Println(os.Getenv("FABRIC_RUN_TEST_JOB"))
		os.Exit(0)
	}
	if len(args) < 5 || !slices.Equal(args[:4], []string{"run", "--preset", "fleet", "--project"}) {
		t.Fatalf("run args = %q", args)
	}
	project := args[4]
	appendTrace("run\n" + project)
	if !slices.Equal(args[5:], []string{"--no-profile", "--live", "--report-fd", "3", "--record-fd", "4", "--cwd", "/workspace/work", "--root", "/guest.tar",
		"--platform", "linux/arm64", "--cpus", "2", "--env=-KEY=has = and spaces", "--", "/guest-tool", "--literal", "space $(ignored)", ""}) {
		t.Fatalf("run args = %q", args)
	}
	info, err := os.Stat(project)
	if err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("project is not private: %v %v", info, err)
	}
	input, err := os.ReadFile(filepath.Join(project, "work", "input.txt"))
	if err != nil || string(input) != "cas input" {
		t.Fatalf("project input = %q, %v", input, err)
	}
	output := filepath.Join(project, "work", "out", "nested", "result.txt")
	if err := os.WriteFile(output, append(input, []byte(", guest output")...), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := os.NewFile(3, "report").WriteString(os.Getenv("FABRIC_RUN_TEST_REPORT")); err != nil {
		t.Fatal(err)
	}
	record, recordFile := os.Getenv("FABRIC_RUN_TEST_RECORD"), os.NewFile(4, "record")
	for _, part := range []string{record[:len(record)/2], record[len(record)/2:]} {
		if _, err := recordFile.WriteString(part); err != nil {
			t.Fatal(err)
		}
	}
	if addr := os.Getenv("FABRIC_RUN_TEST_CANCEL"); addr != "" {
		term := make(chan os.Signal, 1)
		signal.Notify(term, syscall.SIGTERM)
		conn, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := conn.Write([]byte{'R'}); err != nil {
			t.Fatal(err)
		}
		conn.Close()
		<-term
		if _, err := os.Stat(project); err != nil {
			t.Fatalf("scratch removed before Fabric could clean up: %v", err)
		}
		appendTrace("terminated")
		os.Exit(143)
	}
	os.Stdout.Write([]byte{0xff, 0, 'o'})
	os.Stderr.Write([]byte{0xff, 0, 'e'})
	code, err := strconv.Atoi(os.Getenv("FABRIC_RUN_TEST_EXIT"))
	if err != nil {
		t.Fatal(err)
	}
	os.Exit(code)
}

func TestJobRecordLineBoundary(t *testing.T) {
	data, err := os.ReadFile("testdata/job-records.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		MaxLineBytes        int
		Registered, Settled json.RawMessage
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	for _, size := range []int{fixture.MaxLineBytes, fixture.MaxLineBytes + 1} {
		f, err := os.CreateTemp(t.TempDir(), "job")
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		if _, err := fmt.Fprintf(f, "%s\n%-*s\n", fixture.Registered, size-1, fixture.Settled); err != nil {
			t.Fatal(err)
		}
		_, err = readRunRecord(f, 0)
		if (err == nil) != (size == fixture.MaxLineBytes) {
			t.Fatalf("settlement of %d bytes: %v", size, err)
		}
	}
}
