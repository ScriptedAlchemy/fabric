package main

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/actions/scaleset"
)

const fabricTestID = "a1234567-aaab-4aad-baab-0123456789ab"

func encodeEnvelope(files map[string]string) string {
	data, err := json.Marshal(files)
	if err != nil {
		panic(err)
	}
	return base64.StdEncoding.EncodeToString(data)
}

func jitFiles() map[string]string {
	return map[string]string{
		".runner":                base64.StdEncoding.EncodeToString([]byte(`{"ephemeral":"True","disableUpdate":true,"workFolder":"_work"}`)),
		".credentials":           base64.StdEncoding.EncodeToString([]byte("credential-fixture")),
		".credentials_rsaparams": base64.StdEncoding.EncodeToString([]byte("private-key-fixture")),
	}
}

func TestJITArchiveHasOnlyPrivateRegistrationFiles(t *testing.T) {
	files := jitFiles()
	data, err := jitTar(encodeEnvelope(files))
	if err != nil {
		t.Fatal(err)
	}
	r := tar.NewReader(bytes.NewReader(data))
	for _, name := range []string{".runner", ".credentials", ".credentials_rsaparams"} {
		header, err := r.Next()
		if err != nil || header.Name != name || header.Mode != 0600 || header.Typeflag != tar.TypeReg {
			t.Fatalf("entry %s: header %+v, err %v", name, header, err)
		}
		content, err := io.ReadAll(r)
		if err != nil || base64.StdEncoding.EncodeToString(content) != files[name] {
			t.Fatalf("entry %s did not round trip", name)
		}
	}
	if _, err := r.Next(); err != io.EOF {
		t.Fatalf("unexpected entry: %v", err)
	}
	for _, content := range []string{
		`{}`, `null`, `{".runner":"bm8=",".runner":"bm8=",".credentials":"bm8=",".credentials_rsaparams":"bm8="}`,
		`{".runner":"bm8=",".credentials":"bm8=","../.credentials_rsaparams":"bm8="}`,
	} {
		if _, err := jitTar(base64.StdEncoding.EncodeToString([]byte(content))); err == nil {
			t.Fatal("accepted invalid schema")
		}
	}
	for key, value := range map[string]string{"extra": "eA==", ".credentials": "?", ".credentials_rsaparams": ""} {
		files := jitFiles()
		files[key] = value
		if _, err := jitTar(encodeEnvelope(files)); err == nil {
			t.Fatalf("accepted invalid file %s", key)
		}
	}
	for _, settings := range []string{
		`{"ephemeral":false,"disableUpdate":true,"workFolder":"_work"}`,
		`{"ephemeral":true,"disableUpdate":"false","workFolder":"_work"}`,
		`{"ephemeral":true,"disableUpdate":true,"workFolder":"/tmp"}`,
	} {
		files := jitFiles()
		files[".runner"] = base64.StdEncoding.EncodeToString([]byte(settings))
		if _, err := jitTar(encodeEnvelope(files)); err == nil {
			t.Fatal("accepted unsafe runner settings")
		}
	}
}

type fakeRunnerAPI struct {
	invalidEnvelope bool
	lookup          *scaleset.RunnerReference
	minted          []string
	removed         []int64
	mintErr         error
	beforeMint      func(*scaleset.RunnerScaleSetJitRunnerSetting, int)
}

func (f *fakeRunnerAPI) GenerateJitRunnerConfig(_ context.Context, settings *scaleset.RunnerScaleSetJitRunnerSetting, id int) (*scaleset.RunnerScaleSetJitRunnerConfig, error) {
	f.minted = append(f.minted, settings.Name)
	f.beforeMint(settings, id)
	if f.mintErr != nil {
		return nil, f.mintErr
	}
	f.lookup = &scaleset.RunnerReference{ID: len(f.minted), Name: settings.Name, RunnerScaleSetID: id}
	encoded := encodeEnvelope(jitFiles())
	if f.invalidEnvelope {
		encoded = "untrusted-envelope"
	}
	return &scaleset.RunnerScaleSetJitRunnerConfig{Runner: f.lookup, EncodedJITConfig: encoded}, nil
}

func (f *fakeRunnerAPI) GetRunnerByName(_ context.Context, name string) (*scaleset.RunnerReference, error) {
	if f.lookup != nil && f.lookup.Name == name {
		return f.lookup, nil
	}
	return nil, nil
}

func (f *fakeRunnerAPI) RemoveRunner(_ context.Context, id int64) error {
	f.removed = append(f.removed, id)
	f.lookup = nil
	return nil
}

func TestWorkerOwnsRecoveryAcrossLostMintAndFabricExit(t *testing.T) {
	p := testPool()
	path := filepath.Join(t.TempDir(), "arm64-1.json")
	now := time.Unix(1_800_000_000, 0).UTC()
	api := &fakeRunnerAPI{
		mintErr: errors.New("hidden mint response"),
		beforeMint: func(settings *scaleset.RunnerScaleSetJitRunnerSetting, id int) {
			m, err := readMarker(path, p, now)
			if err != nil || m.Name != settings.Name || m.SetID != id || m.Phase != "mint" || settings.WorkFolder != "_work" {
				t.Fatalf("pre-mint marker %+v, error %v", m, err)
			}
		},
	}
	launches := 0
	hold := settlement{state: "lost"}
	inspection := fabricJob{}
	rt := workerRuntime{
		now: func() time.Time { return now },
		inspect: func(_ context.Context, id string) fabricJob {
			if id != fabricTestID {
				t.Fatalf("unexpected inspect ID %s", id)
			}
			return inspection
		},
		launch: func(_ context.Context, _ pool, input []byte, register func(string) error) (settlement, error) {
			launches++
			m, err := readMarker(path, p, now)
			if err != nil || m.Phase != "dispatch" || m.RunnerID <= 0 || m.FabricID != "" {
				t.Fatalf("before dispatch: marker %+v, error %v", m, err)
			}
			if !bytes.Contains(input, []byte("private-key-fixture")) || register(fabricTestID) != nil {
				t.Fatal("registration not streamed or Fabric ID not saved")
			}
			return hold, nil
		},
	}
	if err := rt.run(t.Context(), api, p, path); err == nil || strings.Contains(err.Error(), "hidden mint response") || launches != 0 {
		t.Fatalf("lost mint touched guest or exposed response: %v, %d launches", err, launches)
	}
	api.mintErr = nil
	api.lookup = &scaleset.RunnerReference{ID: 42, Name: api.minted[0], RunnerScaleSetID: p.setID + 1}
	if err := rt.run(t.Context(), api, p, path); err == nil || len(api.removed) != 0 || len(api.minted) != 1 {
		t.Fatalf("mismatched runner was reused or removed: %v", err)
	}
	api.lookup.RunnerScaleSetID = p.setID
	if err := rt.run(t.Context(), api, p, path); err == nil || len(api.removed) != 1 || api.removed[0] != 42 || launches != 1 {
		t.Fatalf("lost Fabric exit: %v, removals %v, launches %d", err, api.removed, launches)
	}
	data, err := os.ReadFile(path)
	if err != nil || bytes.Contains(data, []byte("fixture")) || bytes.Contains(data, []byte(encodeEnvelope(jitFiles()))) {
		t.Fatal("private marker contains registration material")
	}
	now = now.Add(guestHold - time.Second)
	if err := rt.run(t.Context(), api, p, path); err == nil || launches != 1 || len(api.removed) != 1 {
		t.Fatalf("uncertain worker replaced or deleted a live registration: %v", err)
	}
	zero := 0
	inspection = fabricJob{State: "succeeded", ID: fabricTestID, ExitCode: &zero, Finished: now.UnixMilli()}
	hold = settlement{state: "refused"}
	if err := rt.run(t.Context(), api, p, path); err == nil || launches != 2 || !reflect.DeepEqual(api.removed, []int64{42, 2, 3}) {
		t.Fatalf("refusal did not release only its unused registration: %v, %v", err, api.removed)
	}
	m, err := readMarker(path, p, now)
	if err != nil || m.Phase != "settled" || len(api.minted) != 3 || api.minted[0] == api.minted[1] || api.minted[1] == api.minted[2] {
		t.Fatalf("unexpected final worker state %+v, %v, mints %v", m, err, api.minted)
	}
}

func TestWorkerRetiresMatchingRegistrationOnConfirmedExitOrInvalidEnvelope(t *testing.T) {
	p := testPool()
	now := time.Unix(1_800_000_000, 0).UTC()
	zero, failure := 0, 1
	for _, tc := range []struct {
		name            string
		report          settlement
		invalidEnvelope bool
	}{
		{name: "idle listener exit", report: settlement{state: "succeeded", exitCode: &zero}},
		{name: "failed startup", report: settlement{state: "failed", exitCode: &failure}},
		{name: "invalid envelope", invalidEnvelope: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "arm64-1.json")
			api := &fakeRunnerAPI{invalidEnvelope: tc.invalidEnvelope, beforeMint: func(*scaleset.RunnerScaleSetJitRunnerSetting, int) {}}
			rt := workerRuntime{now: func() time.Time { return now },
				launch: func(_ context.Context, _ pool, _ []byte, register func(string) error) (settlement, error) {
					if tc.invalidEnvelope {
						t.Fatal("invalid JIT registration reached Fabric")
					}
					return tc.report, register(fabricTestID)
				},
			}
			err := rt.run(t.Context(), api, p, path)
			if wantError := tc.invalidEnvelope || tc.report.state != "succeeded"; (err != nil) != wantError {
				t.Fatalf("unexpected worker outcome: %v", err)
			}
			if !reflect.DeepEqual(api.removed, []int64{1}) {
				t.Fatalf("known registration did not retire: %v", api.removed)
			}
			m, err := readMarker(path, p, now)
			if err != nil || m.Phase != "settled" {
				t.Fatalf("retired worker left marker %+v, err %v", m, err)
			}
		})
	}
}

func TestLostGuestFreesItsSlotAfterTwoMinutes(t *testing.T) {
	p := testPool()
	start := time.Unix(1_800_000_000, 0).UTC()
	lost := fabricJob{ID: fabricTestID, State: "lost", Finished: start.UnixMilli()}
	for _, tc := range []struct {
		name  string
		job   fabricJob
		after time.Duration
		freed bool
	}{
		{"lost, session may still be open", lost, lostGuestGone - time.Second, false},
		{"lost, guest gone", lost, lostGuestGone, true},
		{"killed by its provider", fabricJob{ID: fabricTestID, State: "killed", Finished: start.UnixMilli()}, 0, true},
		{"lost without a finish time", fabricJob{ID: fabricTestID, State: "lost"}, time.Hour, false},
		{"unknown outcome", fabricJob{ID: fabricTestID, State: "unknown", Finished: start.UnixMilli()}, time.Hour, false},
		{"no Fabric record", fabricJob{}, time.Hour, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "arm64-1.json")
			m := marker{Name: p.label + "-aaaaaaaaaaaaaaaaaaaaaaaa", Phase: "dispatch", FabricID: fabricTestID, SetID: p.setID, RunnerID: 7, At: start}
			if err := writePrivate(path, m); err != nil {
				t.Fatal(err)
			}
			now := start.Add(tc.after)

			f := newFakeScaleSet(p)
			f.now, f.inspect = now, tc.job
			f.units["arm64-1"] = unit{changed: 1}
			slots, err := f.scaler(p, dir).slots(t.Context())
			if err != nil || slots[0].occupied == tc.freed {
				t.Fatalf("coordinator slot %+v, error %v, want freed %v", slots[0], err, tc.freed)
			}

			api := &fakeRunnerAPI{lookup: &scaleset.RunnerReference{ID: 7, Name: m.Name, RunnerScaleSetID: p.setID},
				beforeMint: func(*scaleset.RunnerScaleSetJitRunnerSetting, int) {}}
			launches := 0
			rt := workerRuntime{now: func() time.Time { return now }, inspect: func(context.Context, string) fabricJob { return tc.job },
				launch: func(_ context.Context, _ pool, _ []byte, register func(string) error) (settlement, error) {
					launches++
					if len(api.removed) != 0 {
						t.Fatal("removed a registration GitHub may still use")
					}
					zero := 0
					return settlement{state: "succeeded", exitCode: &zero}, register(fabricTestID)
				}}
			if err := rt.run(t.Context(), api, p, path); (err == nil) != tc.freed || (launches == 1) != tc.freed {
				t.Fatalf("worker launched %d times, error %v, want freed %v", launches, err, tc.freed)
			}
		})
	}
}
