package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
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
	if group != 1 || name != "fabric-live-arm64" {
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

func TestPublisherWritesOneRepositoryEnvironmentVariable(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte("#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$HOME/published\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, up := range []bool{true, false} {
		signal := liveSignal{At: 317, Up: up}
		if err := publish(t.Context(), "owner/repo", liveVariable, signal); err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(filepath.Join(dir, "published"))
		if err != nil {
			t.Fatal(err)
		}
		args := strings.Split(strings.TrimSpace(string(data)), "\n")
		prefix := []string{"variable", "set", "FABRIC_LIVE_SPAN", "--env", "fabric-ci-routing", "--repo", "owner/repo", "--body"}
		if len(args) != len(prefix)+1 || !reflect.DeepEqual(args[:len(args)-1], prefix) {
			t.Fatalf("published with unexpected arguments %v", args)
		}
		var received liveSignal
		if err := json.Unmarshal([]byte(args[len(args)-1]), &received); err != nil || received != signal {
			t.Fatalf("published %+v, want %+v, error %v", received, signal, err)
		}
	}
}

func TestFailedPublishReportsTheReasonFromGitHubCLI(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte("#!/bin/sh\necho 'failed to set variable: HTTP 502' >&2\nexit 1\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := publish(t.Context(), "owner/repo", liveVariable, liveSignal{}); err == nil || err.Error() != "failed to set variable: HTTP 502" {
		t.Fatalf("publish reported %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := publish(ctx, "owner/repo", liveVariable, liveSignal{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled publish reported %v", err)
	}
}
