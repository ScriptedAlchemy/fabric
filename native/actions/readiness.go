package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"time"
)

const (
	readinessInterval = time.Minute
	readinessTimeout  = 10 * time.Second
	readinessClearTTL = 3 * time.Minute
)

var readinessNamePattern = regexp.MustCompile(`^FABRIC_CI_[A-Z0-9_]+_READY$`)

type readinessMachine struct {
	Name                   string   `json:"name"`
	ID                     string   `json:"id"`
	State                  string   `json:"state"`
	Architecture           string   `json:"architecture"`
	Backends               []string `json:"backends"`
	DirectNetworking       bool     `json:"directNetworking"`
	NativeAdmissionRefusal string   `json:"nativeAdmissionRefusal"`
	SampledAt              int64    `json:"sampledAt"`
}

type readinessStatus struct {
	Machines []readinessMachine `json:"machines"`
}

type readinessPayload struct {
	ISO  string `json:"iso"`
	Unix int64  `json:"unix"`
}

type readinessReporter struct {
	now      func() time.Time
	check    func(context.Context, time.Time) (string, error)
	patch    func(context.Context, string) error
	next     time.Time
	inFlight chan struct{}
}

func validateReadinessName(name string) error {
	if !readinessNamePattern.MatchString(name) {
		return errors.New("--readiness-variable must match FABRIC_CI_[A-Z0-9_]+_READY")
	}
	return nil
}

func (r *readinessReporter) contact() {
	now := r.now()
	if now.Before(r.next) {
		return
	}
	r.next = now.Add(readinessInterval)
	if r.inFlight != nil {
		select {
		case <-r.inFlight:
			r.inFlight = nil
		default:
			return
		}
	}

	done := make(chan struct{})
	r.inFlight = done
	go func(contact time.Time) {
		defer close(done)
		ctx, cancel := context.WithTimeout(context.Background(), readinessTimeout)
		defer cancel()

		value := "{}"
		payload, err := r.check(ctx, contact)
		if err != nil {
			fmt.Fprintln(os.Stderr, "readiness check failed:", err)
		} else {
			value = payload
		}
		if err := r.patch(ctx, value); err != nil {
			fmt.Fprintln(os.Stderr, "readiness update failed:", err)
		}
	}(now)
}

func (r *readinessReporter) stop(ctx context.Context) error {
	if r.inFlight != nil {
		select {
		case <-r.inFlight:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	clearCtx, cancel := context.WithTimeout(context.Background(), readinessTimeout)
	defer cancel()
	if err := r.patch(clearCtx, "{}"); err != nil {
		return fmt.Errorf("clear readiness variable: %w", err)
	}
	return nil
}

func readinessJSON(contact time.Time) string {
	expires := contact.Add(readinessClearTTL).UTC()
	data, _ := json.Marshal(readinessPayload{ISO: expires.Format(time.RFC3339), Unix: expires.Unix()})
	return string(data)
}

func (m *readinessMachine) refusal(platform string, contact time.Time) string {
	switch {
	case m.State != "ready":
		return "is " + m.State
	case m.Architecture != strings.TrimPrefix(platform, "linux/"):
		return "architecture is " + m.Architecture
	case !slices.Contains(m.Backends, "native-vm"):
		return "lacks native-vm"
	case !m.DirectNetworking:
		return "lacks direct networking"
	case m.NativeAdmissionRefusal != "":
		return "refuses native admission"
	case m.SampledAt <= 0 || contact.Sub(time.UnixMilli(m.SampledAt)) > readinessInterval:
		return "status is stale"
	}
	return ""
}

// A pinned pool needs its provider. An unpinned pool leaves each runner to the fleet scheduler, so one usable provider is enough.
func parseReadinessStatus(data []byte, provider, platform string, contact time.Time) (string, error) {
	var status readinessStatus
	if err := json.Unmarshal(data, &status); err != nil {
		return "", errors.New("invalid fabric status JSON")
	}
	if provider == "" {
		for i := range status.Machines {
			if status.Machines[i].refusal(platform, contact) == "" {
				return readinessJSON(contact), nil
			}
		}
		return "", fmt.Errorf("none of %d providers can run a %s native guest with direct networking", len(status.Machines), platform)
	}

	var match *readinessMachine
	for i := range status.Machines {
		machine := &status.Machines[i]
		if machine.Name != provider && machine.ID != provider {
			continue
		}
		if match != nil {
			return "", fmt.Errorf("provider %q is ambiguous", provider)
		}
		match = machine
	}
	if match == nil {
		return "", fmt.Errorf("provider %q was not found", provider)
	}
	if why := match.refusal(platform, contact); why != "" {
		return "", fmt.Errorf("provider %q %s", provider, why)
	}
	return readinessJSON(contact), nil
}

func scrubbedEnv() []string {
	keys := []string{"HOME", "PATH", "TMPDIR", "FABRIC_HOME", "FABRIC_NATIVE_IMAGE_DIR", "UNKERNEL_BUILD_DIR",
		"DOCKER_CONFIG", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"}
	env := make([]string, 0, len(keys))
	for _, key := range keys {
		if value, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+value)
		}
	}
	return env
}

func (c config) readinessCheck(ctx context.Context, contact time.Time) (string, error) {
	cmd := exec.CommandContext(ctx, c.node, c.cli, "status", "--json")
	cmd.Env = scrubbedEnv()
	cmd.Stderr = io.Discard
	cmd.WaitDelay = readinessTimeout
	data, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("read fabric status: %w", err)
	}
	return parseReadinessStatus(data, strings.Join(c.providers, ""), c.platform, contact)
}

func githubVariablePatch(repo, name string) func(context.Context, string) error {
	return func(ctx context.Context, value string) error {
		cmd := exec.CommandContext(ctx, "gh", "api", "--hostname", "github.com", "--method", "PATCH",
			fmt.Sprintf("repos/%s/actions/variables/%s", repo, name), "-f", "value="+value)
		return cmd.Run()
	}
}

func newReadinessReporter(c config) *readinessReporter {
	return &readinessReporter{
		now:   time.Now,
		check: c.readinessCheck,
		patch: githubVariablePatch(c.repo, c.readinessVariable),
	}
}
