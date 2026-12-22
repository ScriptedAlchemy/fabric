package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/actions/scaleset"
)

type fakeProvision struct {
	set       *scaleset.RunnerScaleSet
	created   int
	createErr error
}

func (f *fakeProvision) GetRunnerScaleSetByID(_ context.Context, _ int) (*scaleset.RunnerScaleSet, error) {
	return f.set, nil
}

func (f *fakeProvision) GetRunnerScaleSet(_ context.Context, group int, name string) (*scaleset.RunnerScaleSet, error) {
	if group != 1 || name != "fabric-jit-arm64" {
		return nil, errors.New("unexpected lookup")
	}
	return f.set, nil
}

func (f *fakeProvision) CreateRunnerScaleSet(_ context.Context, set *scaleset.RunnerScaleSet) (*scaleset.RunnerScaleSet, error) {
	f.created++
	set.ID = 17
	f.set = set
	return set, f.createErr
}

func TestProvisionOnlyCreatesMissingSetsAndVerifiesPinnedIdentity(t *testing.T) {
	p := testPool()
	p.setID = 0
	f := &fakeProvision{createErr: errors.New("response lost")}
	if _, err := provisionPool(t.Context(), f, p); err == nil || f.created != 1 {
		t.Fatalf("uncertain create was repeated or confirmed: %v, %d creations", err, f.created)
	}
	if id, err := provisionPool(t.Context(), f, p); err != nil || id != 17 || f.created != 1 {
		t.Fatalf("existing set was not reused after loss: ID %d, error %v, creations %d", id, err, f.created)
	}
	for _, change := range []func(*scaleset.RunnerScaleSet){
		func(s *scaleset.RunnerScaleSet) { s.ID++ },
		func(s *scaleset.RunnerScaleSet) { s.RunnerGroupID++ },
		func(s *scaleset.RunnerScaleSet) { s.Name = "foreign" },
		func(s *scaleset.RunnerScaleSet) {
			s.Labels = append(s.Labels, scaleset.Label{Name: "extra", Type: "system"})
		},
		func(s *scaleset.RunnerScaleSet) { s.RunnerSetting.DisableUpdate = false },
	} {
		p = testPool()
		f.set = testSet(p)
		change(f.set)
		if _, err := provisionPool(t.Context(), f, p); err == nil || f.created != 1 {
			t.Fatalf("mismatched set accepted or recreated: %+v, error %v", f.set, err)
		}
	}
}

func TestPrivateConfigurationAndSlotNames(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	valid := config{Repository: "owner/repo", ARM64: poolConfig{Image: "sha256:" + strings.Repeat("a", 64)}, X64: poolConfig{Image: "sha256:" + strings.Repeat("b", 64)}, Avoid: []string{}}
	if err := writePrivate(path, valid); err != nil {
		t.Fatal(err)
	}
	if _, err := loadConfig(path, true); err != nil {
		t.Fatal(err)
	}
	if _, err := loadConfig(path, false); err == nil {
		t.Fatal("serve accepted unpinned sets")
	}
	armID, x64ID := 17, 18
	valid.ARM64.SetID, valid.X64.SetID = &armID, &x64ID
	if err := writePrivate(path, valid); err != nil {
		t.Fatal(err)
	}
	if _, err := loadConfig(path, false); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*config){
		func(c *config) { c.Repository = "../repo" },
		func(c *config) { c.Repository = "owner/.." },
		func(c *config) { c.ARM64.Image = "latest" },
		func(c *config) { c.Avoid = nil },
		func(c *config) { c.Avoid = []string{"m5-pro"} },
		func(c *config) { c.Avoid = []string{"SHA256:" + strings.Repeat("a", 64) + ",wasm"} },
		func(c *config) { c.X64.SetID = new(int) },
		func(c *config) { c.X64.SetID = c.ARM64.SetID },
	} {
		broken := valid
		change(&broken)
		if err := writePrivate(path, broken); err != nil {
			t.Fatal(err)
		}
		if _, err := loadConfig(path, true); err == nil {
			t.Fatalf("accepted invalid config %+v", broken)
		}
	}
	first, second := "SHA256:"+strings.Repeat("c", 64), "SHA256:"+strings.Repeat("d", 64)
	valid.Avoid = []string{first, second}
	if err := writePrivate(path, valid); err != nil {
		t.Fatal(err)
	}
	loaded, err := loadConfig(path, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range loaded.pools() {
		for _, dryRun := range []bool{true, false} {
			if args := fabricArgs(p, dryRun); !slices.Equal(args[:3], []string{"run", "--requires", "native,not=" + first + ",not=" + second}) {
				t.Fatalf("%s jobs run with %v", p.label, args)
			}
		}
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	if err := os.Mkdir(filepath.Join(home, ".config"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := writePrivate(filepath.Join(home, ".config", "fabric-ci-jit.json"), valid); err != nil {
		t.Fatal(err)
	}
	pools := valid.pools()
	for _, name := range []string{"arm64-0", pools[0].slot(pools[0].limit + 1), "arm64-01", pools[1].slot(pools[1].limit + 1), "amd64-1", "../x64-1"} {
		if err := run(t.Context(), []string{"worker", name}); err == nil || err.Error() != "unsupported worker instance" {
			t.Fatalf("worker accepted %q: %v", name, err)
		}
	}
}

func TestPublisherWritesOneRepositoryEnvironmentVariable(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte("#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$HOME/published\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, arm := range []int{4, 0} {
		snapshot := capacitySnapshot{At: 317, Free: map[string]int{"fabric-jit-arm64": arm, "fabric-jit-x64": 0}}
		if err := publish(t.Context(), "owner/repo", placesVariable, snapshot); err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(filepath.Join(dir, "published"))
		if err != nil {
			t.Fatal(err)
		}
		args := strings.Split(strings.TrimSpace(string(data)), "\n")
		prefix := []string{"variable", "set", "FABRIC_RUNNER_PLACES", "--env", "fabric-ci-routing", "--repo", "owner/repo", "--body"}
		if len(args) != len(prefix)+1 || !reflect.DeepEqual(args[:len(args)-1], prefix) {
			t.Fatalf("published with unexpected arguments %v", args)
		}
		var received capacitySnapshot
		if err := json.Unmarshal([]byte(args[len(args)-1]), &received); err != nil || !reflect.DeepEqual(snapshot, received) {
			t.Fatalf("published %+v, want %+v, error %v", received, snapshot, err)
		}
	}
}

func TestFailedPublishReportsTheReasonFromGitHubCLI(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte("#!/bin/sh\necho 'failed to set variable: HTTP 502' >&2\nexit 1\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := publish(t.Context(), "owner/repo", freeVariable, capacitySnapshot{}); err == nil || err.Error() != "failed to set variable: HTTP 502" {
		t.Fatalf("publish reported %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := publish(ctx, "owner/repo", freeVariable, capacitySnapshot{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled publish reported %v", err)
	}
}
