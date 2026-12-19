package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os/exec"

	"github.com/actions/scaleset"
)

type account struct {
	ID int64 `json:"id"`
}

type repository struct {
	ID       int64   `json:"id"`
	FullName string  `json:"full_name"`
	Owner    account `json:"owner"`
}

type workflowRun struct {
	ID              int64      `json:"id"`
	Path            string     `json:"path"`
	Event           string     `json:"event"`
	HeadBranch      string     `json:"head_branch"`
	HeadSHA         string     `json:"head_sha"`
	Repository      repository `json:"repository"`
	HeadRepository  repository `json:"head_repository"`
	Actor           account    `json:"actor"`
	TriggeringActor account    `json:"triggering_actor"`
	PullRequests    []struct {
		Number int64 `json:"number"`
		Head   struct {
			SHA  string     `json:"sha"`
			Repo repository `json:"repo"`
		} `json:"head"`
	} `json:"pull_requests"`
}

// The scale set event has no actor or head repository. Independently verify
// them with GitHub before creating any runner, even for a familiar label.
func readWorkflowRun(ctx context.Context, repo string, id int64) (workflowRun, error) {
	var run workflowRun
	path := fmt.Sprintf("repos/%s/actions/runs/%d", repo, id)
	data, err := exec.CommandContext(ctx, "gh", "api", "--hostname", "github.com", path).Output()
	if err != nil {
		return run, err
	}
	err = json.Unmarshal(data, &run)
	return run, err
}

func (run workflowRun) accepts(repo, workflow string, job scaleset.JobMessageBase) bool {
	owner := run.Repository.Owner.ID
	if owner <= 0 || run.Actor.ID != owner || run.TriggeringActor.ID != owner ||
		run.ID != job.WorkflowRunID || run.Event != job.EventName ||
		run.Repository.FullName != repo || run.Repository.ID <= 0 || run.HeadRepository.ID != run.Repository.ID ||
		run.Path != ".github/workflows/"+workflow {
		return false
	}
	prefix := repo + "/" + run.Path + "@refs/"
	switch run.Event {
	case "push", "workflow_dispatch":
		return run.HeadBranch == "main" && job.JobWorkflowRef == prefix+"heads/main"
	case "pull_request":
		for _, pr := range run.PullRequests {
			if pr.Number > 0 && pr.Head.Repo.ID == run.Repository.ID && pr.Head.SHA != "" && pr.Head.SHA == run.HeadSHA &&
				job.JobWorkflowRef == fmt.Sprintf("%spull/%d/merge", prefix, pr.Number) {
				return true
			}
		}
	}
	return false
}
