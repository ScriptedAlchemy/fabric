package main

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/actions/scaleset"
)

func TestOwnerCIIsExplicit(t *testing.T) {
	for _, scope := range []string{"--repo a/b", "--org a --group CI", "--repo a/b --workflow gate.yml --span --provider a --provider b"} {
		if _, err := parse(strings.Fields("node cli start --image i --label fabric-test --owner-ci " + scope)); err == nil {
			t.Fatal("accepted", scope)
		}
	}
	c, err := parse(strings.Fields("node cli start --image i --label fabric-test --owner-ci --repo a/b --workflow gate.yml"))
	if err != nil || !c.ownerCI {
		t.Fatal("explicit CI policy refused", err)
	}
}

func TestOwnerCIRequiresIndependentRunEvidence(t *testing.T) {
	const payload = `{
		"id":12,"event":"pull_request","path":".github/workflows/gate.yml",
		"actor":{"id":123},"triggering_actor":{"id":123},"head_sha":"abc",
		"repository":{"id":4,"full_name":"a/b","owner":{"id":123}},
		"head_repository":{"id":4},
		"pull_requests":[{"number":7,"head":{"repo":{"id":4},"sha":"abc"}}]
	}`
	const prefix = "a/b/.github/workflows/gate.yml@refs/"
	job := scaleset.JobMessageBase{JobID: "job", RepositoryName: "b", OwnerName: "a", WorkflowRunID: 12,
		EventName: "pull_request", JobWorkflowRef: prefix + "pull/7/merge"}
	var run workflowRun
	p := pool{repo: "a/b", workflow: "gate.yml"}
	assign := func() bool {
		clear(p.direct)
		err := p.Scale(t.Context(), &scaleset.RunnerScaleSetMessage{JobAssignedMessages: []*scaleset.JobAssigned{{JobMessageBase: job}}})
		return err == nil && p.verified(job)
	}
	if assign() {
		t.Fatal("manual-only policy admitted PR")
	}
	p.verifyRun = func(_ context.Context, repo string, id int64) (workflowRun, error) {
		if repo != "a/b" || id != 12 {
			t.Fatal("lookup used untrusted name or wrong run")
		}
		return run, nil
	}
	for _, change := range []func(*workflowRun){
		func(r *workflowRun) { r.Actor.ID++ }, func(r *workflowRun) { r.TriggeringActor.ID++ },
		func(r *workflowRun) { r.Repository.Owner.ID = 0 }, func(r *workflowRun) { r.Repository.FullName = "other/b" },
		func(r *workflowRun) { r.HeadRepository.ID++ }, func(r *workflowRun) { r.ID++ },
		func(r *workflowRun) { r.Path += ".old" }, func(r *workflowRun) { r.Event = "pull_request_target" },
		func(r *workflowRun) { r.HeadSHA = "other" }, func(r *workflowRun) { r.PullRequests[0].Number++ },
		func(r *workflowRun) { r.PullRequests[0].Head.Repo.ID++ }, func(r *workflowRun) { r.PullRequests = nil },
	} {
		if err := json.Unmarshal([]byte(payload), &run); err != nil {
			t.Fatal(err)
		}
		change(&run)
		if assign() {
			t.Fatalf("accepted unverified metadata: %+v", run)
		}
	}
	if err := json.Unmarshal([]byte(payload), &run); err != nil {
		t.Fatal(err)
	}
	if !assign() {
		t.Fatal("refused verified PR")
	}
	for _, event := range []string{"push", "workflow_dispatch", "pull_request_target", "workflow_run"} {
		job.EventName, run.Event = event, event
		job.JobWorkflowRef = prefix + "heads/main"
		run.HeadBranch = "main"
		if assign() != (event == "push" || event == "workflow_dispatch") {
			t.Fatal(event)
		}
		run.HeadBranch = "other"
		if assign() {
			t.Fatal("wrong branch", event)
		}
	}
	p.verifyRun = func(context.Context, string, int64) (workflowRun, error) { return run, errors.New("unavailable") }
	run.Event, job.EventName, run.HeadBranch = "push", "push", "main"
	if assign() {
		t.Fatal("accepted a failed run lookup")
	}
}
