package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"regexp"
	"slices"
	"time"
)

const (
	guestCPUs    = 4
	guestMemory  = 8192
	admission    = 15 * time.Minute
	guestTimeout = 59 * time.Minute
	guestHold    = admission + guestTimeout
	offerMaxAge  = time.Minute
	// A silent peer session closes after 45 seconds, which stops its jobs, and a guest dies with its
	// provider. A job Fabric recorded as lost therefore has no guest left after this.
	lostGuestGone = 2 * time.Minute
)

func fabricArgs(p pool, dryRun bool) []string {
	args := []string{"run", "--requires", "native,host=linux", "--no-project", "--network", "direct", "--stdin",
		"--platform", p.platform, "--image", p.image, "--user", "0:0", "--cpus", "4", "--memory-mib", "8192",
		"--deadline", "15m", "--timeout", "59m"}
	if dryRun {
		args = append(args, "--dry-run", "--json", "--check-providers")
	} else {
		args = append(args, "--record-fd", "3")
	}
	return append(args, "--", "/opt/fabric-ci/start.sh")
}

type machineOffer struct {
	ID, Host, State, Platform, Architecture                 string
	Backends                                                []string
	DirectNetworking                                        bool
	SampledAt                                               int64
	FreeSlots, FreeCores, FreeMemoryMiB, FreeGuestBudgetMiB *int
}

type fabricStatus struct {
	Machines []machineOffer
}

type eligibility struct {
	ID, Verdict, Backend, Platform string
	EffectiveTimeoutMs, SampledAt  int64
}

type fabricPlan struct {
	Program, Mode, Verification, Platform, Network string
	TimeoutMs, DeadlineMs                          int64
	Eligibility                                    []eligibility
}

func freshOffer(at int64, now time.Time) bool {
	return at > 0 && at <= now.UnixMilli() && now.UnixMilli()-at < offerMaxAge.Milliseconds()
}

func capacity(status fabricStatus, plan fabricPlan, p pool, now time.Time) (int, error) {
	invalid := errors.New("Fabric capacity evidence unavailable")
	if status.Machines == nil || plan.Eligibility == nil || plan.Program != "start.sh" ||
		plan.Mode != "fleet" || plan.Verification != "snapshot" || plan.Platform != p.platform || plan.Network != "direct" ||
		plan.TimeoutMs != guestTimeout.Milliseconds() || plan.DeadlineMs != admission.Milliseconds() {
		return 0, invalid
	}
	machines := make(map[string]machineOffer, len(status.Machines))
	for _, row := range status.Machines {
		if _, duplicate := machines[row.ID]; row.ID == "" || duplicate {
			return 0, invalid
		}
		machines[row.ID] = row
	}
	byHost := map[string]int{}
	seen := map[string]bool{}
	for _, row := range plan.Eligibility {
		if row.ID == "" || seen[row.ID] {
			return 0, invalid
		}
		seen[row.ID] = true
		switch row.Verdict {
		case "waiting", "incompatible", "unknown":
			continue
		case "available":
		default:
			return 0, invalid
		}
		m := machines[row.ID]
		if m.State != "ready" || m.Host == "" || m.Platform != "linux" || "linux/"+m.Architecture != p.platform ||
			!m.DirectNetworking || !slices.Contains(m.Backends, "native-vm") || row.Backend != "native-vm" ||
			row.Platform != p.platform || row.EffectiveTimeoutMs != guestTimeout.Milliseconds() ||
			!freshOffer(row.SampledAt, now) || !freshOffer(m.SampledAt, now) {
			continue
		}
		for _, n := range []*int{m.FreeSlots, m.FreeCores, m.FreeMemoryMiB, m.FreeGuestBudgetMiB} {
			if n == nil || *n < 0 {
				return 0, invalid
			}
		}
		free := min(*m.FreeSlots, *m.FreeCores/guestCPUs, *m.FreeMemoryMiB/guestMemory, *m.FreeGuestBudgetMiB/guestMemory)
		byHost[m.Host] = max(byHost[m.Host], min(free, p.limit))
	}
	free := 0
	for _, n := range byHost {
		free = min(p.limit, free+n)
	}
	return free, nil
}

func fabricCapacity(ctx context.Context, p pool) (int, error) {
	statusBytes, err := output(ctx, "fabric", "status", "--json")
	if err != nil {
		return 0, errors.New("Fabric status failed")
	}
	planBytes, err := output(ctx, "fabric", fabricArgs(p, true)...)
	if err != nil {
		return 0, errors.New("Fabric dry run failed")
	}
	var status fabricStatus
	var plan fabricPlan
	if json.Unmarshal(statusBytes, &status) != nil || json.Unmarshal(planBytes, &plan) != nil {
		return 0, errors.New("invalid Fabric status or dry run")
	}
	return capacity(status, plan, p, time.Now())
}

var jobID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

type settlement struct {
	state    string
	exitCode *int
}

func (s settlement) releasesSlot() bool {
	switch s.state {
	case "refused", "queued":
		return s.exitCode == nil
	case "succeeded":
		return s.exitCode != nil && *s.exitCode == 0
	case "failed":
		return s.exitCode != nil && *s.exitCode >= 0 && *s.exitCode <= 255
	default:
		return false
	}
}

func readRecords(r io.Reader, register func(string) error) settlement {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 4096), 4096)
	scanner.Split(func(data []byte, atEOF bool) (int, []byte, error) {
		if atEOF && len(data) > 0 && !bytes.Contains(data, []byte{'\n'}) {
			return 0, nil, errors.New("unterminated Fabric record")
		}
		return bufio.ScanLines(data, atEOF)
	})
	var registered string
	var result settlement
	for scanner.Scan() {
		var record struct {
			ID, Type, State   string
			Provider, Backend string
			ExitCode          *int
			Clipped           *struct{ Stdout, Stderr *bool }
		}
		decoder := json.NewDecoder(bytes.NewReader(scanner.Bytes()))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&record) != nil || decoder.Decode(new(any)) != io.EOF || !jobID.MatchString(record.ID) || result.state != "" {
			return settlement{}
		}
		switch record.Type {
		case "registered":
			if registered != "" || record.State != "" || record.Clipped != nil || record.ExitCode != nil || record.Provider != "" || record.Backend != "" ||
				register(record.ID) != nil {
				return settlement{}
			}
			registered = record.ID
		case "settled":
			if record.ID != registered || record.State == "" || record.Clipped == nil || record.Clipped.Stdout == nil || record.Clipped.Stderr == nil {
				return settlement{}
			}
			result = settlement{record.State, record.ExitCode}
		default:
			return settlement{}
		}
	}
	if scanner.Err() != nil {
		return settlement{}
	}
	return result
}

func launchFabric(ctx context.Context, p pool, tar []byte, register func(string) error) (settlement, error) {
	r, w, err := os.Pipe()
	if err != nil {
		return settlement{}, errors.New("cannot open Fabric record descriptor")
	}
	defer r.Close()
	defer w.Close()
	ctx, cancel := context.WithTimeout(ctx, guestHold+time.Minute)
	defer cancel()
	cmd := command(ctx, "fabric", fabricArgs(p, false)...)
	cmd.Stdin = bytes.NewReader(tar)
	cmd.ExtraFiles = []*os.File{w}
	cmd.WaitDelay = 10 * time.Second
	if err := cmd.Start(); err != nil {
		return settlement{}, errors.New("cannot start the Fabric CLI")
	}
	w.Close()
	result := make(chan settlement, 1)
	go func() {
		report := readRecords(r, register)
		io.Copy(io.Discard, r)
		result <- report
	}()
	_ = cmd.Wait()
	return awaitRecordClose(ctx, r, result)
}

func awaitRecordClose(ctx context.Context, r *os.File, result <-chan settlement) (settlement, error) {
	select {
	case report := <-result:
		return report, nil
	case <-ctx.Done():
		r.Close()
		<-result
		return settlement{}, errors.New("Fabric record did not close")
	}
}

type fabricJob struct {
	ID, State string
	Finished  int64
	ExitCode  *int
	Providers []string
}

func inspectFabric(ctx context.Context, id string) fabricJob {
	data, err := output(ctx, "fabric", "inspect", id, "--json")
	var job fabricJob
	if err != nil || json.Unmarshal(data, &job) != nil || job.ID != id {
		return fabricJob{}
	}
	return job
}

func (j fabricJob) settled() bool {
	return j.Finished > 0 && (settlement{j.State, j.ExitCode}).releasesSlot()
}

// guestGone reports a guest that ended without a usable exit. A provider reports killed only after it
// stopped the guest. A provider restart leaves lost.
func (j fabricJob) guestGone(now time.Time) bool {
	return j.Finished > 0 && (j.State == "killed" ||
		j.State == "lost" && now.Sub(time.UnixMilli(j.Finished)) >= lostGuestGone)
}

func (j fabricJob) admitted() bool {
	return j.Finished == 0 && len(j.Providers) == 1 && j.Providers[0] != "" &&
		(j.State == "admitted" || j.State == "running")
}
