package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"slices"
	"strconv"
	"time"
)

// A job cannot leave the label it was queued for. The signal keeps new runs away while no job starts, and the runs that
// were queued before are cancelled after this, so they fail in sight instead of waiting a day. It is longer than any
// job may run here, so machines that are only full have had time to take them.
const strandedAfter = 45 * time.Minute

func githubJSON(ctx context.Context, path string, value any) error {
	data, err := output(ctx, "gh", "api", path)
	if err != nil || json.Unmarshal(data, value) != nil {
		return errors.New("GitHub Actions lookup failed")
	}
	return nil
}

// strandedRuns lists the unfinished runs with a job that has been queued for the label since before the given time.
func strandedRuns(ctx context.Context, repo, label string, before time.Time) ([]int64, error) {
	var stranded []int64
	for _, status := range []string{"queued", "in_progress"} {
		var runs struct {
			WorkflowRuns []struct{ ID int64 } `json:"workflow_runs"`
		}
		if err := githubJSON(ctx, fmt.Sprintf("repos/%s/actions/runs?status=%s&per_page=100", repo, status), &runs); err != nil {
			return nil, err
		}
		for _, run := range runs.WorkflowRuns {
			var jobs struct {
				Jobs []struct {
					Status    string
					Labels    []string
					CreatedAt time.Time `json:"created_at"`
				}
			}
			if err := githubJSON(ctx, fmt.Sprintf("repos/%s/actions/runs/%d/jobs?per_page=100", repo, run.ID), &jobs); err != nil {
				return nil, err
			}
			for _, job := range jobs.Jobs {
				if job.Status == "queued" && slices.Contains(job.Labels, label) && job.CreatedAt.Before(before) && !slices.Contains(stranded, run.ID) {
					stranded = append(stranded, run.ID)
				}
			}
		}
	}
	return stranded, nil
}

func cancelStranded(ctx context.Context, repo string, d *dispatcher) {
	ticker := time.NewTicker(patience)
	defer ticker.Stop()
	downSince := time.Now()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		now := time.Now()
		if signalAt([]*dispatcher{d}, now, false).Up {
			downSince = now
			continue
		}
		if now.Sub(downSince) < strandedAfter {
			continue
		}
		runs, err := strandedRuns(ctx, repo, d.pool.label, now.Add(-strandedAfter))
		if err != nil {
			log.Printf("%s: %s", d.pool.label, err)
			continue
		}
		for _, run := range runs {
			_, err := output(ctx, "gh", "run", "cancel", strconv.FormatInt(run, 10), "--repo", repo)
			log.Printf("%s has started no job for %s. Cancelled GitHub run %d: %t", d.pool.label, now.Sub(downSince).Round(time.Minute), run, err == nil)
		}
	}
}
