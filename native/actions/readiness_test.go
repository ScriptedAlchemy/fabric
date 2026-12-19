package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestReadinessOptionRestrictionsAndX64(t *testing.T) {
	valid := "node cli start --repo a/b --workflow ci.yml --owner-ci --readiness-variable FABRIC_CI_X64_READY --provider x64 --platform linux/amd64 --label fabric-x --image runner"
	c, err := parse(strings.Fields(valid))
	if err != nil {
		t.Fatal(err)
	}
	cmd := c.command(t.Context(), "registration")
	if c.readinessVariable != "FABRIC_CI_X64_READY" || !strings.Contains(strings.Join(cmd.Args, " "), "run --no-project --on x64 --network direct --image runner --platform linux/amd64 ") {
		t.Fatalf("unexpected config: %+v", c)
	}

	cases := map[string][]string{
		"invalid name":       {"--readiness-variable", "BAD", "--owner-ci", "--provider", "a"},
		"missing owner":      {"--readiness-variable", "FABRIC_CI_X64_READY", "--provider", "a"},
		"multiple providers": {"--owner-ci", "--readiness-variable", "FABRIC_CI_X64_READY", "--provider", "a", "--provider", "b"},
		"span":               {"--owner-ci", "--readiness-variable", "FABRIC_CI_X64_READY", "--provider", "a", "--span", "--provider", "b"},
	}
	for name, extra := range cases {
		args := []string{"node", "cli", "start", "--repo", "a/b", "--workflow", "ci.yml", "--label", "fabric-x", "--image", "runner"}
		args = append(args, extra...)
		if _, err := parse(args); err == nil {
			t.Fatalf("accepted %s", name)
		}
	}
	if _, err := parse(strings.Fields("node cli probe --readiness-variable FABRIC_CI_X64_READY --image runner")); err == nil {
		t.Fatal("accepted readiness variable on probe")
	}
	fleet, err := parse(strings.Fields(strings.Replace(valid, "--provider x64 ", "--max-runners 3 ", 1)))
	if err != nil || fleet.maxRunners != 3 || !strings.Contains(strings.Join(fleet.command(t.Context(), "registration").Args, " "), "run --no-project --preset fleet --network direct ") {
		t.Fatalf("unpinned pool did not leave placement to the fleet: %v", err)
	}
}

func TestReadinessStatusSelection(t *testing.T) {
	contact := time.Unix(1797656460, 0).UTC()
	nowMS := contact.Add(-5 * time.Second).UnixMilli()
	machine := func(changes func(*readinessMachine)) string {
		m := readinessMachine{
			Name: "x64", ID: "id-x64", State: "ready", Architecture: "amd64",
			Backends: []string{"wasm", "native-vm"}, DirectNetworking: true, SampledAt: nowMS,
		}
		if changes != nil {
			changes(&m)
		}
		data, _ := json.Marshal(readinessStatus{Machines: []readinessMachine{m}})
		return string(data)
	}
	valid := machine(nil)
	value, err := parseReadinessStatus([]byte(valid), "x64", "linux/amd64", contact)
	if err != nil {
		t.Fatal(err)
	}
	wantPayload := `{"iso":"2026-12-19T05:04:00Z","unix":1797656640}`
	if value != wantPayload {
		t.Fatalf("payload=%s want=%s", value, wantPayload)
	}
	assertReadinessPayload(t, value, contact)

	for name, payload := range map[string]string{
		"offline":    machine(func(m *readinessMachine) { m.State = "offline" }),
		"wrong arch": machine(func(m *readinessMachine) { m.Architecture = "arm64" }),
		"wasm only":  machine(func(m *readinessMachine) { m.Backends = []string{"wasm"} }),
		"network":    machine(func(m *readinessMachine) { m.DirectNetworking = false }),
		"refusal":    machine(func(m *readinessMachine) { m.NativeAdmissionRefusal = "disk" }),
		"stale":      machine(func(m *readinessMachine) { m.SampledAt = contact.Add(-2 * time.Minute).UnixMilli() }),
	} {
		if _, err := parseReadinessStatus([]byte(payload), "x64", "linux/amd64", contact); err == nil {
			t.Fatalf("accepted %s", name)
		}
	}

	multiple := `{"machines":[
		{"name":"x64","id":"1","state":"ready","architecture":"amd64","backends":["native-vm"],"directNetworking":true,"sampledAt":` + fmt.Sprint(nowMS) + `},
		{"name":"x64","id":"2","state":"ready","architecture":"amd64","backends":["native-vm"],"directNetworking":true,"sampledAt":` + fmt.Sprint(nowMS) + `}]}`
	if _, err := parseReadinessStatus([]byte(multiple), "x64", "linux/amd64", contact); err == nil {
		t.Fatal("accepted ambiguous provider")
	}

	busy, arm := readinessMachine{}, readinessMachine{}
	json.Unmarshal([]byte(machine(func(m *readinessMachine) { m.Name, m.NativeAdmissionRefusal = "busy", "disk" })), &struct{ Machines []*readinessMachine }{[]*readinessMachine{&busy}})
	json.Unmarshal([]byte(machine(func(m *readinessMachine) { m.Name, m.Architecture = "arm", "arm64" })), &struct{ Machines []*readinessMachine }{[]*readinessMachine{&arm}})
	fleet := func(machines ...readinessMachine) []byte {
		data, _ := json.Marshal(readinessStatus{Machines: machines})
		return data
	}
	var usable readinessMachine
	json.Unmarshal([]byte(valid), &struct{ Machines []*readinessMachine }{[]*readinessMachine{&usable}})
	if value, err := parseReadinessStatus(fleet(busy, arm, usable, usable), "", "linux/amd64", contact); err != nil || value != wantPayload {
		t.Fatalf("an unpinned pool with one usable provider is ready: %q %v", value, err)
	}
	for name, machines := range map[string][]readinessMachine{"no providers": nil, "none usable": {busy, arm}} {
		if _, err := parseReadinessStatus(fleet(machines...), "", "linux/amd64", contact); err == nil {
			t.Fatalf("an unpinned pool was ready with %s", name)
		}
	}

}

func TestReadinessFollowsSuccessfulPolls(t *testing.T) {
	now := time.Date(2026, 12, 19, 5, 4, 0, 0, time.UTC)
	first := now
	var patches []string
	r := &readinessReporter{
		now: func() time.Time { return now },
		check: func(_ context.Context, contact time.Time) (string, error) {
			if contact.Equal(first.Add(time.Minute)) {
				return "", errors.New("provider unreachable")
			}
			return readinessJSON(contact), nil
		},
		patch: func(_ context.Context, value string) error {
			patches = append(patches, value)
			if len(patches) == 2 {
				return errors.New("GitHub unavailable")
			}
			return nil
		},
	}
	p := pool{readiness: r}
	for _, elapsed := range []time.Duration{0, 15 * time.Second, time.Minute, 2 * time.Minute} {
		now = first.Add(elapsed)
		if err := p.Scale(t.Context(), nil); err != nil {
			t.Fatal(err)
		}
		if r.inFlight == nil {
			t.Fatal("no check after a successful GitHub poll")
		}
		<-r.inFlight
	}
	if err := r.stop(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(patches) != 4 || patches[1] != "{}" || patches[3] != "{}" {
		t.Fatalf("expected renewal, offline, recovery and shutdown, got %v", patches)
	}
	assertReadinessPayload(t, patches[0], first)
	assertReadinessPayload(t, patches[2], now)
}

func TestBusyProbeDoesNotBlockTheListenerOrOverlap(t *testing.T) {
	now := time.Unix(1797656640, 0)
	release := make(chan struct{})
	var patches int
	r := &readinessReporter{
		now: func() time.Time { return now },
		check: func(ctx context.Context, _ time.Time) (string, error) {
			select {
			case <-release:
				return "{}", nil
			case <-ctx.Done():
				return "", ctx.Err()
			}
		},
		patch: func(context.Context, string) error { patches++; return nil },
	}
	r.contact()
	first := r.inFlight
	now = now.Add(time.Minute)
	r.contact()
	close(release)
	if r.inFlight != first {
		t.Fatal("started a second probe during a pending check")
	}
	if err := r.stop(t.Context()); err != nil || patches != 2 {
		t.Fatalf("expected pending renewal then shutdown, got %d patches and %v", patches, err)
	}
}

func TestGitHubVariablePatchUsesRawFieldAndExactPath(t *testing.T) {
	dir := t.TempDir()
	script := filepath.Join(dir, "gh")
	log := filepath.Join(dir, "calls")
	scriptContent := `#!/bin/sh
printf '%s\n' "$*" >> "` + log + `"
exit 0
`
	if err := os.WriteFile(script, []byte(scriptContent), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	patch := githubVariablePatch("owner/repo", "FABRIC_CI_X64_READY")
	if err := patch(t.Context(), `{"iso":"2026-12-19T05:07:00Z","unix":1797656820}`); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	want := `api --hostname github.com --method PATCH repos/owner/repo/actions/variables/FABRIC_CI_X64_READY -f value={"iso":"2026-12-19T05:07:00Z","unix":1797656820}`
	if strings.TrimSpace(string(data)) != want {
		t.Fatalf("gh args: %q", string(data))
	}
}

func TestReadinessCommandScrubsEnvironmentAndSelectsProvider(t *testing.T) {
	dir := t.TempDir()
	status := filepath.Join(dir, "fabric")
	log := filepath.Join(dir, "env")
	contact := time.Unix(1797656460, 0).UTC()
	payload := `{"machines":[{"name":"pinned","id":"id","state":"ready","architecture":"amd64","backends":["native-vm"],"directNetworking":true,"sampledAt":` + fmt.Sprint(contact.Add(-time.Second).UnixMilli()) + `}]}`
	script := `#!/bin/sh
printf '%s\n' "$*" >> "` + log + `"
env | grep -E '^(GH_TOKEN|GITHUB_TOKEN|SECRET|FABRIC_HOME)=' >> "` + log + `" || true
printf '%s' '` + payload + `'
`
	if err := os.WriteFile(status, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GH_TOKEN", "secret-token")
	t.Setenv("SECRET", "secret-value")
	t.Setenv("FABRIC_HOME", dir)
	c := config{node: status, cli: "cli", providers: []string{"id"}, platform: "linux/amd64"}
	value, err := c.readinessCheck(t.Context(), contact)
	if err != nil {
		t.Fatal(err)
	}
	assertReadinessPayload(t, value, contact)
	data, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	text := string(data)
	if !strings.Contains(text, "status --json") || strings.Contains(text, "secret-token") || strings.Contains(text, "SECRET=secret-value") {
		t.Fatalf("command environment leaked or wrong args: %s", text)
	}
	if !strings.Contains(text, "FABRIC_HOME="+dir) {
		t.Fatalf("scrubbed env omitted FABRIC_HOME: %s", text)
	}
}

func assertReadinessPayload(t *testing.T, value string, contact time.Time) {
	t.Helper()
	var got readinessPayload
	if err := json.Unmarshal([]byte(value), &got); err != nil {
		t.Fatal(err)
	}
	expires := contact.Add(3 * time.Minute).UTC()
	want := readinessPayload{ISO: expires.Format(time.RFC3339), Unix: expires.Unix()}
	if got != want {
		t.Fatalf("payload=%#v want=%#v raw=%s", got, want, value)
	}
}
