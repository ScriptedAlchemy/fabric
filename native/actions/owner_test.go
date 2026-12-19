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
	const current = `{"number":7,"user":{"id":123},"head":{"repo":{"id":4},"sha":"abc"}}`
	var pr pullRequest
	var lookupErr error
	p.github = func(_ context.Context, path string, result any) error {
		switch path {
		case "repos/a/b/actions/runs/12":
			*result.(*workflowRun) = run
			return nil
		case "repos/a/b/pulls/7":
			*result.(*pullRequest) = pr
			return lookupErr
		default:
			t.Fatalf("unexpected GitHub lookup %s", path)
			return nil
		}
	}
	if err := json.Unmarshal([]byte(current), &pr); err != nil {
		t.Fatal(err)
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
	for _, change := range []func(*pullRequest){
		func(r *pullRequest) { r.User.ID++ }, func(r *pullRequest) { r.User.ID = 0 },
		func(r *pullRequest) { r.Head.SHA = "new" }, func(r *pullRequest) { r.Head.Repo.ID++ },
		func(r *pullRequest) { r.Number++ },
	} {
		original := pr
		change(&pr)
		if assign() {
			t.Fatalf("owner edit admitted a different author or revision: %+v", pr)
		}
		pr = original
	}
	lookupErr = errors.New("pull request unavailable")
	if assign() {
		t.Fatal("admitted a PR without independent author evidence")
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
	p.github = func(context.Context, string, any) error { return errors.New("unavailable") }
	run.Event, job.EventName, run.HeadBranch = "push", "push", "main"
	if assign() {
		t.Fatal("accepted a failed run lookup")
	}
}
