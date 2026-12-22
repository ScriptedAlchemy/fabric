package main

import (
	"bytes"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestFabricLaunchKeepsRegistrationAndRecordsOffTheProcessEnvironment(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("HOME", dir)
	t.Setenv("FABRIC_HOME", filepath.Join(dir, "fabric-home"))
	t.Setenv("GH_TOKEN", "secret-host-token")
	t.Setenv("ACTIONS_RUNNER_INPUT_JITCONFIG", "secret-env-jit")
	executable := filepath.Join(dir, "fabric")
	script := `#!/bin/sh
printf '%s\n' "$@" > "$HOME/args"
env > "$HOME/env"
cat > "$HOME/received"
printf '%s\n' '{"type":"settled","id":"a1234567-aaab-4aad-baab-0123456789ab","state":"succeeded","exitCode":0,"clipped":{"stdout":false,"stderr":false}}' >&2
printf '%s\n' '{"type":"registered","id":"a1234567-aaab-4aad-baab-0123456789ab"}' >&3
printf '%s\n' '{"type":"settled","id":"a1234567-aaab-4aad-baab-0123456789ab","state":"queued","clipped":{"stdout":false,"stderr":false}}' >&3
exit 1
`
	if err := os.WriteFile(executable, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	input, err := jitTar(encodeEnvelope(jitFiles()))
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range (config{ARM64: poolConfig{Image: "sha256:" + strings.Repeat("a", 64)}, X64: poolConfig{Image: "sha256:" + strings.Repeat("b", 64)}}).pools() {
		var registered string
		report, err := launchFabric(t.Context(), p, input, func(id string) error { registered = id; return nil })
		if err != nil || !report.releasesSlot() || report.state != "queued" || registered != fabricTestID {
			t.Fatalf("trusted record was not received: report %+v, ID %s, error %v", report, registered, err)
		}
		read := func(name string) []byte {
			t.Helper()
			data, err := os.ReadFile(filepath.Join(dir, name))
			if err != nil {
				t.Fatal(err)
			}
			return data
		}
		want := []string{"run", "--requires", "native", "--no-project", "--network", "direct", "--stdin", "--platform", p.platform,
			"--image", p.image, "--user", "0:0", "--cpus", "4", "--memory-mib", "8192", "--deadline", "15m", "--timeout", "59m",
			"--record-fd", "3", "--", "/opt/fabric-ci/start.sh"}
		args := strings.Fields(string(read("args")))
		if !reflect.DeepEqual(args, want) {
			t.Fatalf("launch got argv %v, want %v", args, want)
		}
		planned := append(append([]string{}, want[:len(want)-4]...), "--dry-run", "--json", "--check-providers", "--", "/opt/fabric-ci/start.sh")
		if !reflect.DeepEqual(fabricArgs(p, true), planned) {
			t.Fatalf("dry run got argv %v, want %v", fabricArgs(p, true), planned)
		}
		env := read("env")
		if bytes.Contains(env, []byte("secret-")) || bytes.Contains(env, []byte("fixture")) || !bytes.Contains(env, []byte("FABRIC_HOME=")) ||
			!bytes.Equal(read("received"), input) {
			t.Fatal("registration escaped stdin or the launch lost its Fabric home")
		}
	}
}

func TestOnlyMatchingCompleteFabricRecordsReleaseSlots(t *testing.T) {
	registered := `{"type":"registered","id":"a1234567-aaab-4aad-baab-0123456789ab"}` + "\n"
	settled := `{"type":"settled","id":"a1234567-aaab-4aad-baab-0123456789ab","state":"succeeded","exitCode":0,"clipped":{"stdout":false,"stderr":false}}`
	for _, input := range []string{registered, settled + "\n", registered + settled, registered + settled + "\n{}\n", registered + registered + settled + "\n",
		registered + strings.Replace(settled, "a1234567", "12345678", 1) + "\n", registered + strings.Replace(settled, "succeeded", "lost", 1) + "\n",
		registered + strings.Replace(settled, `,"exitCode":0`, "", 1) + "\n",
		registered + strings.Replace(settled, `"stderr":false`, `"stderr":null`, 1) + "\n"} {
		if r := readRecords(strings.NewReader(input), func(string) error { return nil }); r.releasesSlot() {
			t.Fatalf("incomplete or uncertain report freed a slot: %q", input)
		}
	}
	if r := readRecords(strings.NewReader(registered+settled+"\n"), func(string) error { return nil }); !r.releasesSlot() {
		t.Fatal("confirmed exit did not settle the slot")
	}
}

func TestCapacityJoinsByProviderAndCountsEachPhysicalHostOnce(t *testing.T) {
	p := testPool()
	now := time.Unix(1_800_000_000, 0)
	offer := func(id, physical string, cores, slots, memory, budget int) machineOffer {
		return machineOffer{ID: id, Host: physical, State: "ready", Platform: "linux", Architecture: "arm64", Backends: []string{"native-vm"},
			DirectNetworking: true, SampledAt: now.UnixMilli(), FreeSlots: &slots, FreeCores: &cores, FreeMemoryMiB: &memory, FreeGuestBudgetMiB: &budget}
	}
	plan := fabricPlan{Program: "start.sh", Mode: "fleet", Verification: "snapshot", Platform: p.platform, Network: "direct",
		TimeoutMs: guestTimeout.Milliseconds(), DeadlineMs: admission.Milliseconds()}
	status := fabricStatus{Machines: []machineOffer{
		offer("first", "host-1", 8, 9, 23_000, 40_000), offer("alias", "host-1", 8, 9, 30_000, 38_000),
		offer("second", "host-2", 48, 7, 40_000, 8_192), offer("short", "host-3", 48, 7, 8_191, 40_000),
		offer("stale", "host-4", 48, 7, 40_000, 40_000), offer("incompatible", "host-5", 48, 7, 40_000, 40_000),
	}}
	status.Machines[4].SampledAt = now.Add(-offerMaxAge).UnixMilli()
	status.Machines[1].Platform = "darwin"
	status.Machines[5].Architecture = "amd64"
	for _, host := range status.Machines {
		plan.Eligibility = append(plan.Eligibility, eligibility{ID: host.ID, Verdict: "available", Backend: "native-vm", Platform: p.platform,
			EffectiveTimeoutMs: guestTimeout.Milliseconds(), SampledAt: now.UnixMilli()})
	}
	plan.Eligibility = append(plan.Eligibility, eligibility{ID: "missing", Verdict: "available", Backend: "native-vm", Platform: p.platform,
		EffectiveTimeoutMs: guestTimeout.Milliseconds(), SampledAt: now.UnixMilli()})
	if got, err := capacity(status, plan, p, now); err != nil || got != 3 {
		t.Fatalf("capacity %d, want 3, error %v", got, err)
	}
	for _, change := range []func(*fabricPlan){
		func(plan *fabricPlan) { plan.Verification = "unavailable" },
		func(plan *fabricPlan) { plan.Eligibility = nil },
		func(plan *fabricPlan) { plan.Eligibility = append(plan.Eligibility, plan.Eligibility[0]) },
	} {
		bad := plan
		change(&bad)
		if free, err := capacity(status, bad, p, now); free != 0 || err == nil {
			t.Fatalf("invalid snapshot reported %d with error %v", free, err)
		}
	}
}
