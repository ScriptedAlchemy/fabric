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
	ID              int64         `json:"id"`
	Path            string        `json:"path"`
	Event           string        `json:"event"`
	HeadBranch      string        `json:"head_branch"`
	HeadSHA         string        `json:"head_sha"`
	Repository      repository    `json:"repository"`
	HeadRepository  repository    `json:"head_repository"`
	Actor           account       `json:"actor"`
	TriggeringActor account       `json:"triggering_actor"`
	PullRequests    []pullRequest `json:"pull_requests"`
}

type pullRequest struct {
	Number int64   `json:"number"`
	User   account `json:"user"`
	Head   struct {
		SHA  string     `json:"sha"`
		Repo repository `json:"repo"`
	} `json:"head"`
}

func readGitHub(ctx context.Context, path string, result any) error {
	data, err := exec.CommandContext(ctx, "gh", "api", "--hostname", "github.com", path).Output()
	if err != nil {
		return err
	}
	return json.Unmarshal(data, result)
}

func (p *pool) trusted(ctx context.Context, job scaleset.JobMessageBase) bool {
	if job.OwnerName+"/"+job.RepositoryName != p.repo {
		return false
	}
	path := ".github/workflows/" + p.workflow
	prefix := p.repo + "/" + path + "@refs/"
	if p.github == nil {
		return job.EventName == "workflow_dispatch" && job.JobWorkflowRef == prefix+"heads/main"
	}
	var run workflowRun
	if job.WorkflowRunID <= 0 || p.github(ctx, fmt.Sprintf("repos/%s/actions/runs/%d", p.repo, job.WorkflowRunID), &run) != nil {
		return false
	}
	owner := run.Repository.Owner.ID
	if owner <= 0 || run.Actor.ID != owner || run.TriggeringActor.ID != owner ||
		run.ID != job.WorkflowRunID || run.Event != job.EventName ||
		run.Repository.FullName != p.repo || run.Repository.ID <= 0 || run.HeadRepository.ID != run.Repository.ID ||
		run.Path != path {
		return false
	}
	switch run.Event {
	case "push", "workflow_dispatch":
		return run.HeadBranch == "main" && job.JobWorkflowRef == prefix+"heads/main"
	case "pull_request":
		for _, pr := range run.PullRequests {
			if pr.Number <= 0 || pr.Head.Repo.ID != run.Repository.ID || pr.Head.SHA == "" || pr.Head.SHA != run.HeadSHA ||
				job.JobWorkflowRef != fmt.Sprintf("%spull/%d/merge", prefix, pr.Number) {
				continue
			}
			var current pullRequest
			return p.github(ctx, fmt.Sprintf("repos/%s/pulls/%d", p.repo, pr.Number), &current) == nil &&
				current.Number == pr.Number && current.User.ID == owner &&
				current.Head.Repo.ID == run.Repository.ID && current.Head.SHA == run.HeadSHA
		}
	}
	return false
}
