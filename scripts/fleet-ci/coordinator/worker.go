package main

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/actions/scaleset"
)

var runnerSuffix = regexp.MustCompile(`^[a-f0-9]{24}$`)

func runnerNamed(p pool, name string) bool {
	return len(name) == len(p.label)+25 && name[:len(p.label)+1] == p.label+"-" && runnerSuffix.MatchString(name[len(p.label)+1:])
}

func jitTar(encoded string) ([]byte, error) {
	invalid := errors.New("invalid GitHub JIT registration envelope")
	if len(encoded) == 0 || len(encoded) > 128*1024 {
		return nil, invalid
	}
	envelope, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil {
		return nil, invalid
	}
	decoder := json.NewDecoder(bytes.NewReader(envelope))
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		return nil, invalid
	}
	files := map[string][]byte{}
	for decoder.More() {
		key, err := decoder.Token()
		name, ok := key.(string)
		if err != nil || !ok || (name != ".runner" && name != ".credentials" && name != ".credentials_rsaparams") || files[name] != nil {
			return nil, invalid
		}
		var value string
		if decoder.Decode(&value) != nil || value == "" {
			return nil, invalid
		}
		data, err := base64.StdEncoding.Strict().DecodeString(value)
		if err != nil || len(data) == 0 {
			return nil, invalid
		}
		files[name] = data
	}
	if _, err := decoder.Token(); err != nil || decoder.Decode(new(any)) != io.EOF || len(files) != 3 {
		return nil, invalid
	}
	var runner struct {
		Ephemeral, DisableUpdate json.RawMessage
		WorkFolder               string
	}
	isTrue := func(value json.RawMessage) bool {
		return string(value) == "true" || strings.EqualFold(string(value), `"true"`)
	}
	if json.Unmarshal(files[".runner"], &runner) != nil || !isTrue(runner.Ephemeral) || !isTrue(runner.DisableUpdate) || runner.WorkFolder != "_work" {
		return nil, invalid
	}
	var buffer bytes.Buffer
	writer := tar.NewWriter(&buffer)
	for _, name := range []string{".runner", ".credentials", ".credentials_rsaparams"} {
		data := files[name]
		if err := writer.WriteHeader(&tar.Header{Name: name, Mode: 0600, Size: int64(len(data))}); err != nil {
			return nil, invalid
		}
		if _, err := writer.Write(data); err != nil {
			return nil, invalid
		}
	}
	if err := writer.Close(); err != nil {
		return nil, invalid
	}
	return buffer.Bytes(), nil
}

const retrySlotAfter = time.Minute

type marker struct {
	Name, Phase, FabricID string
	SetID, RunnerID       int
	At                    time.Time
}

func readMarker(path string, p pool, now time.Time) (marker, error) {
	var m marker
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return m, nil
	}
	invalid := errors.New("invalid private slot marker")
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 || info.Size() > 4096 {
		return m, invalid
	}
	data, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(data, &m) != nil || !runnerNamed(p, m.Name) || m.SetID != p.setID || m.RunnerID < 0 ||
		m.At.IsZero() || m.At.After(now) || (m.FabricID != "" && !jobID.MatchString(m.FabricID)) {
		return marker{}, invalid
	}
	switch m.Phase {
	case "mint", "unused", "settled":
	case "dispatch":
		if m.RunnerID <= 0 {
			return marker{}, invalid
		}
	default:
		return marker{}, invalid
	}
	return m, nil
}

type runnerAPI interface {
	GenerateJitRunnerConfig(context.Context, *scaleset.RunnerScaleSetJitRunnerSetting, int) (*scaleset.RunnerScaleSetJitRunnerConfig, error)
	GetRunnerByName(context.Context, string) (*scaleset.RunnerReference, error)
	RemoveRunner(context.Context, int64) error
}

func sameRunner(ref *scaleset.RunnerReference, m marker) bool {
	return ref != nil && ref.ID > 0 && ref.Name == m.Name && ref.RunnerScaleSetID == m.SetID && (m.RunnerID == 0 || ref.ID == m.RunnerID)
}

// errJobRunning means GitHub has not yet ended the job of a runner that is gone.
var errJobRunning = errors.New("GitHub still counts the runner's job as running")

func removeUnused(ctx context.Context, client runnerAPI, m marker) error {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	ref, err := client.GetRunnerByName(ctx, m.Name)
	if err != nil {
		return errors.New("look up unused runner failed")
	}
	if ref == nil {
		return nil
	}
	if !sameRunner(ref, m) {
		return errors.New("unused runner identity does not match")
	}
	if err := client.RemoveRunner(ctx, int64(ref.ID)); errors.Is(err, scaleset.JobStillRunningError) {
		return errJobRunning
	} else if err != nil {
		return errors.New("remove unused runner failed")
	}
	return nil
}

func newRunner(p pool, now time.Time) marker {
	var unique [12]byte
	rand.Read(unique[:])
	return marker{Name: p.label + "-" + hex.EncodeToString(unique[:]), SetID: p.setID, Phase: "mint", At: now}
}

// mint registers m at GitHub and returns its registration files. It saves m before the request, so a runner whose
// reply was lost can still be found by name, and again once GitHub has numbered it.
func mint(ctx context.Context, client runnerAPI, p pool, m *marker, save func() error) ([]byte, error) {
	if err := save(); err != nil {
		return nil, err
	}
	log.Printf("runner %s minting for scale set %d", m.Name, p.setID)
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	jit, err := client.GenerateJitRunnerConfig(noRetry(ctx), &scaleset.RunnerScaleSetJitRunnerSetting{Name: m.Name, WorkFolder: "_work"}, p.setID)
	if err != nil || jit == nil || !sameRunner(jit.Runner, *m) {
		return nil, errors.New("mint could not be confirmed")
	}
	m.RunnerID = jit.Runner.ID
	if err := save(); err != nil {
		return nil, err
	}
	return jitTar(jit.EncodedJITConfig)
}

type workerRuntime struct {
	now     func() time.Time
	inspect func(context.Context, string) fabricJob
	launch  func(context.Context, pool, []byte, func(string) error) (settlement, error)
}

func (rt workerRuntime) run(ctx context.Context, client runnerAPI, p pool, path string) error {
	old, err := readMarker(path, p, rt.now())
	if err != nil {
		return err
	}
	switch old.Phase {
	case "dispatch":
		var job fabricJob
		if old.FabricID != "" {
			job = rt.inspect(ctx, old.FabricID)
		}
		// A lost or killed guest may have been running a job, so its registration is left for GitHub to retire.
		if job.settled() {
			if err := removeUnused(ctx, client, old); err != nil {
				return err
			}
		} else if !job.guestGone(rt.now()) && rt.now().Before(old.At.Add(guestHold)) {
			return errors.New("previous Fabric guest is unconfirmed")
		}
	case "mint", "unused":
		if err := removeUnused(ctx, client, old); err != nil {
			return err
		}
	}
	m := newRunner(p, rt.now())
	save := func() error {
		if err := writePrivate(path, m); err != nil {
			return errors.New("save private slot marker")
		}
		return nil
	}
	retire := func() error {
		m.Phase = "unused"
		if err := save(); err != nil {
			return err
		}
		if err := removeUnused(ctx, client, m); err != nil {
			return err
		}
		m.Phase = "settled"
		return save()
	}
	registration, err := mint(ctx, client, p, &m, save)
	if err != nil {
		if m.RunnerID > 0 {
			err = errors.Join(err, retire())
		}
		return err
	}
	m.Phase, m.At = "dispatch", rt.now()
	if err := save(); err != nil {
		return err
	}
	report, err := rt.launch(ctx, p, registration, func(id string) error {
		m.FabricID = id
		if err := save(); err != nil {
			return err
		}
		log.Printf("runner %s registered Fabric job %s", m.Name, id)
		return nil
	})
	m.At = rt.now()
	if err != nil || !report.releasesSlot() {
		if err := save(); err != nil {
			return err
		}
		return fmt.Errorf("runner %s Fabric job %q exit unconfirmed", m.Name, m.FabricID)
	}
	log.Printf("runner %s Fabric job %s settled %s", m.Name, m.FabricID, report.state)
	if err := retire(); err != nil {
		return err
	}
	if report.state != "succeeded" {
		return errors.New("Fabric guest did not exit successfully")
	}
	return nil
}

func worker(ctx context.Context, repo string, p pool, dir, slot string) error {
	held, err := lock(filepath.Join(dir, slot+".lock"))
	if err != nil {
		return errors.New("worker slot is already owned")
	}
	defer held.Close()
	client, err := githubClient(ctx, repo, "worker", p.setID)
	if err != nil {
		return err
	}
	if _, err := readSet(ctx, client, p); err != nil {
		return err
	}
	rt := workerRuntime{now: time.Now, inspect: inspectFabric, launch: launchFabric}
	return rt.run(ctx, client, p, filepath.Join(dir, slot+".json"))
}
