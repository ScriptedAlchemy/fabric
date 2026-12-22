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
	"io"
	"log"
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

const retryAfter = time.Minute

type marker struct {
	Name, Phase     string
	SetID, RunnerID int
	At              time.Time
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
