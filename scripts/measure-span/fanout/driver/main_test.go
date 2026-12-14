package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "member" {
		os.Exit(fixtureMember(os.Getenv("FANOUT_FIXTURE")))
	}
	os.Exit(m.Run())
}

func fixtureMember(mode string) int {
	encoder := json.NewEncoder(os.Stdout)
	if encoder.Encode(frame{T: "hello"}) != nil {
		return 2
	}
	identity := regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
	input := bufio.NewScanner(os.Stdin)
	packet := make([]byte, 22+64<<10)
	packet[1] = 1
	binary.LittleEndian.PutUint32(packet[2:], 64<<10)
	packet[21] = 1
	packet[22] = '\n'
	sent := 0
	for input.Scan() {
		var request frame
		if json.Unmarshal(input.Bytes(), &request) != nil || !identity.MatchString(request.ID) {
			return 2
		}
		switch {
		case request.ID == "00000000-0000-0000-0000-000000000001" && request.T != "signal":
			if sent <= 64<<20 {
				if _, err := os.Stdout.Write(packet); err != nil {
					return 2
				}
				sent += 64 << 10
			}
		case request.T == "spawn":
			status, signal, startError := 0, 9, "start rejected"
			reply := frame{T: "exit", ID: request.ID, Status: &status}
			switch mode {
			case "status":
				status = 7
			case "signal":
				reply.Status, reply.Signal = nil, &signal
			case "error":
				reply.Status, reply.Error = nil, &startError
			case "missing":
				return 0
			}
			if encoder.Encode(reply) != nil {
				return 2
			}
		}
	}
	if mode == "member" {
		return 3
	}
	return 0
}

func TestDriverOutcomes(t *testing.T) {
	driver := filepath.Join(t.TempDir(), "fanout-driver")
	if out, err := exec.Command("go", "build", "-o", driver, ".").CombinedOutput(); err != nil {
		t.Fatalf("build: %v\n%s", err, out)
	}
	member, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, trial := range []struct{ mode, failure string }{
		{"success", ""}, {"status", "p0: status 7"}, {"signal", "p0: signal 9"},
		{"error", "p0: start rejected"}, {"member", "member: exit status 3"}, {"missing", "p0: missing outcome"},
	} {
		t.Run(trial.mode, func(t *testing.T) {
			cmd := exec.Command(driver, member, member, "1")
			cmd.Env = append(os.Environ(), "FANOUT_FIXTURE="+trial.mode)
			out, err := cmd.Output()
			var evidence report
			if decodeErr := json.Unmarshal(out, &evidence); decodeErr != nil {
				t.Fatalf("driver report: %v\n%s\ncommand error: %v", decodeErr, out, err)
			}
			if trial.failure == "" {
				if err != nil || len(evidence.Failures) != 0 || len(evidence.SpawnTimesMs) != 1 {
					t.Fatalf("success: %v %+v", err, evidence)
				}
				return
			}
			if exit, ok := err.(*exec.ExitError); !ok || exit.ExitCode() != 1 {
				t.Fatalf("expected exit 1, got %v", err)
			}
			if !strings.Contains(fmt.Sprint(evidence.Failures), trial.failure) {
				t.Fatalf("expected %q, got %v", trial.failure, evidence.Failures)
			}
		})
	}
}
