package main

import (
	"context"
	"errors"
	"io"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/actions/scaleset"
)

func TestScopeAndPlacement(t *testing.T) {
	start := []string{"node", "cli", "start", "--image", "runner", "--label", "fabric-test"}
	for _, flags := range []string{
		"", "--repo ../repo", "--repo enterprises/name", "--org org", "--org org --group DEFAULT",
		"--repo a/b --org org --group team", "--repo a/b --label self-hosted", "--repo a/b --max-runners 0",
		"--repo a/b --workflow ../ci.yml", "--repo a/b --deadline 0s", "--repo a/b --timeout -1h", "--repo a/b --span", "--repo a/b --provider a --provider b",
		"--repo a/b --span --provider a --provider a", "--repo a/b --span --provider a --provider b --platform linux/amd64",
	} {
		if _, err := parse(append(start, strings.Fields(flags)...)); err == nil {
			t.Errorf("accepted %q", flags)
		}
	}
	for _, flags := range []string{"--repo a/b", "--org org --group restricted"} {
		if _, err := parse(append(start, strings.Fields(flags)...)); err != nil {
			t.Fatal(err)
		}
	}
}

func TestControllerTokenStaysOnController(t *testing.T) {
	c, err := parse(strings.Fields("node cli start --repo a/b --label fabric-test --image runner --token-stdin"))
	if err != nil || !c.tokenStdin {
		t.Fatal("missing token input option", err)
	}
	for _, invalid := range []string{"", "\n", "secret\nsecond", "secret value", "secret\x00", strings.Repeat("x", 8193)} {
		if _, err := client(c, strings.NewReader(invalid)); err == nil || strings.Contains(err.Error(), "secret") {
			t.Fatal("invalid token accepted or exposed")
		}
	}
	t.Setenv("GH_TOKEN", "secret")
	if _, err := client(c, strings.NewReader("secret\n")); err != nil {
		t.Fatal(err)
	}
	cmd := c.command(t.Context(), "jit")
	data, err := io.ReadAll(cmd.Stdin)
	if err != nil || string(data) != "jit\n" || strings.Contains(strings.Join(append(cmd.Args, cmd.Environ()...), " "), "secret") {
		t.Fatal("controller token reached the guest command")
	}
	c.tokenStdin = false
	t.Setenv("FABRIC_ACTIONS_CLIENT_ID", "")
	if _, err := client(c, strings.NewReader("secret\n")); err == nil {
		t.Fatal("stdin used without opt-in")
	}
}

func TestFabricCommand(t *testing.T) {
	t.Setenv("FABRIC_HOME", "/private/fleet")
	t.Setenv("FABRIC_ACTIONS_KEY_FILE", "/secret")
	t.Setenv("GITHUB_TOKEN", "secret")
	for _, test := range []struct{ args, placement, suffix string }{
		{"probe", "run --no-project --preset fleet", "-- /usr/local/bin/start-runner --probe"},
		{"start --repo a/b --label fabric-a --provider first", "run --no-project --on first", "--stdin -- /usr/local/bin/start-runner"},
		{"start --repo a/b --label fabric-a --span --provider first --provider second", "span --provider first --provider second", "--stdin -- /usr/local/bin/start-runner --span"},
	} {
		c, err := parse(strings.Fields("node cli " + test.args + " --image runner"))
		if err != nil {
			t.Fatal(err)
		}
		cmd := c.command(t.Context(), "secret")
		want := "node cli " + test.placement + " --network direct --image runner --platform linux/arm64 --cpus 4 --memory-mib 8192 --deadline 1800000ms " + test.suffix
		if strings.Join(cmd.Args, " ") != want || strings.Contains(strings.Join(cmd.Environ(), " "), "secret") || !slices.Contains(cmd.Env, "FABRIC_HOME=/private/fleet") {
			t.Fatal("unexpected placement, arguments or credential forwarding")
		}
		if c.probe {
			if cmd.Stdin != nil {
				t.Fatal("probe received credentials")
			}
		} else if data, err := io.ReadAll(cmd.Stdin); err != nil || string(data) != "secret\n" {
			t.Fatal("JIT configuration missing from stdin")
		}
	}
}

func TestScaleByAssignment(t *testing.T) {
	var names []string
	p := pool{
		max: 2, active: make(map[string]*runner),
		acquire: func(_ context.Context, ids []int64) ([]int64, error) {
			if !slices.Equal(ids, []int64{7}) {
				t.Fatalf("acquiring %v", ids)
			}
			return ids, nil
		},
		jit: func(_ context.Context, name string) (*scaleset.RunnerScaleSetJitRunnerConfig, error) {
			names = append(names, name)
			return &scaleset.RunnerScaleSetJitRunnerConfig{EncodedJITConfig: name}, nil
		},
		run: func(ctx context.Context, _ string) error { <-ctx.Done(); return ctx.Err() },
	}
	defer p.stop()
	scale := func(msg *scaleset.RunnerScaleSetMessage, active, total int) {
		t.Helper()
		if err := p.Scale(t.Context(), msg); err != nil {
			t.Fatal(err)
		}
		if len(p.active) != active || len(names) != total {
			t.Fatalf("active=%d created=%d", len(p.active), len(names))
		}
	}
	scale(&scaleset.RunnerScaleSetMessage{JobAvailableMessages: []*scaleset.JobAvailable{{JobMessageBase: scaleset.JobMessageBase{RunnerRequestID: 7}}}}, 0, 0)
	assigned := &scaleset.RunnerScaleSetMessage{Statistics: &scaleset.RunnerScaleSetStatistic{TotalAssignedJobs: 3}}
	scale(assigned, 2, 2)
	scale(assigned, 2, 2)
	scale(&scaleset.RunnerScaleSetMessage{JobStartedMessages: []*scaleset.JobStarted{{RunnerName: names[0]}}}, 2, 2)
	first := p.active[names[0]]
	first.cancel()
	<-first.done
	scale(nil, 2, 2)
	finished := &scaleset.RunnerScaleSetMessage{JobCompletedMessages: []*scaleset.JobCompleted{{RunnerName: names[0]}}, Statistics: &scaleset.RunnerScaleSetStatistic{TotalAssignedJobs: 1}}
	scale(finished, 1, 2)
	scale(finished, 1, 2)
	scale(&scaleset.RunnerScaleSetMessage{Statistics: &scaleset.RunnerScaleSetStatistic{}}, 0, 2)
}

func TestFinishedRunnerExitsBeforeCancellation(t *testing.T) {
	for _, exits := range []bool{true, false} {
		finish := make(chan struct{})
		cancelled := make(chan bool, 1)
		var name string
		p := pool{
			max: 1, active: make(map[string]*runner),
			jit: func(_ context.Context, runner string) (*scaleset.RunnerScaleSetJitRunnerConfig, error) {
				name = runner
				return &scaleset.RunnerScaleSetJitRunnerConfig{EncodedJITConfig: runner}, nil
			},
			run: func(ctx context.Context, _ string) error {
				select {
				case <-finish:
				case <-ctx.Done():
				}
				cancelled <- ctx.Err() != nil
				return ctx.Err()
			},
			grace: func() <-chan time.Time {
				expired := make(chan time.Time)
				if exits {
					close(finish)
				} else {
					close(expired)
				}
				return expired
			},
		}
		if err := p.Scale(t.Context(), &scaleset.RunnerScaleSetMessage{Statistics: &scaleset.RunnerScaleSetStatistic{TotalAssignedJobs: 1}}); err != nil {
			t.Fatal(err)
		}
		err := p.Scale(t.Context(), &scaleset.RunnerScaleSetMessage{
			JobCompletedMessages: []*scaleset.JobCompleted{{RunnerName: name}}, Statistics: &scaleset.RunnerScaleSetStatistic{},
		})
		if err != nil || len(p.active) != 0 || <-cancelled == exits {
			t.Fatalf("exits=%v: err=%v active=%d", exits, err, len(p.active))
		}
	}
}

func TestLaunchFailureReleasesRegistrationAndIdlePollReplacesCapacity(t *testing.T) {
	var names []string
	removed := make(chan int64, 2)
	p := pool{
		max: 1, active: make(map[string]*runner),
		jit: func(_ context.Context, name string) (*scaleset.RunnerScaleSetJitRunnerConfig, error) {
			names = append(names, name)
			return &scaleset.RunnerScaleSetJitRunnerConfig{EncodedJITConfig: name, Runner: &scaleset.RunnerReference{ID: len(names), Name: name}}, nil
		},
		run:    func(context.Context, string) error { return errors.New("no provider") },
		remove: func(_ context.Context, id int64) error { removed <- id; return nil },
	}
	defer p.stop()
	if err := p.Scale(t.Context(), &scaleset.RunnerScaleSetMessage{Statistics: &scaleset.RunnerScaleSetStatistic{TotalAssignedJobs: 1}}); err != nil {
		t.Fatal(err)
	}
	<-p.active[names[0]].done
	if err := p.Scale(t.Context(), nil); err != nil {
		t.Fatal(err)
	}
	if len(names) != 2 || names[0] == names[1] || <-removed != 1 {
		t.Fatal("failed runner reused or leaked")
	}
}

func TestNoLaunchAfterAcquireOrJITError(t *testing.T) {
	p := pool{
		max: 1, active: make(map[string]*runner),
		acquire: func(context.Context, []int64) ([]int64, error) { return nil, errors.New("acquire failed") },
		jit: func(context.Context, string) (*scaleset.RunnerScaleSetJitRunnerConfig, error) {
			return &scaleset.RunnerScaleSetJitRunnerConfig{EncodedJITConfig: "invalid\ninput"}, nil
		},
	}
	msg := &scaleset.RunnerScaleSetMessage{Statistics: &scaleset.RunnerScaleSetStatistic{TotalAssignedJobs: 1}, JobAvailableMessages: []*scaleset.JobAvailable{{}}}
	if err := p.Scale(t.Context(), msg); err == nil || err.Error() != "acquire failed" {
		t.Fatal(err)
	}
	msg.JobAvailableMessages = nil
	if err := p.Scale(t.Context(), msg); err == nil || len(p.active) != 0 {
		t.Fatal("accepted invalid JIT config")
	}
}

func TestLongJobAndAdmissionBudgets(t *testing.T) {
	for _, placement := range []string{"", "--span --provider one --provider two"} {
		c, err := parse(strings.Fields("node cli start --repo a/b --label fabric-ci --image runner --timeout 8h --deadline 45m " + placement))
		if err != nil {
			t.Fatal(err)
		}
		args := c.command(t.Context(), "jit").Args
		if !strings.Contains(strings.Join(args, " "), "--deadline 2700000ms --timeout 28800000ms --stdin") {
			t.Fatalf("missing independent startup and guest budgets: %v", args)
		}
	}
}

func TestRepositoryAcquiresOnlyManualRunsOfTheTrustedWorkflowOnMain(t *testing.T) {
	p := pool{
		repo: "a/b", workflow: "fabric-actions.yml", acquired: make(map[int64]bool),
		max: 1, active: make(map[string]*runner),
		acquire: func(_ context.Context, ids []int64) ([]int64, error) {
			if !slices.Equal(ids, []int64{7}) {
				t.Fatalf("untrusted request in %v", ids)
			}
			return ids, nil
		},
	}
	const ref = "a/b/.github/workflows/fabric-actions.yml@refs/heads/main"
	job := func(id int64, owner, event, workflow string) *scaleset.JobAvailable {
		return &scaleset.JobAvailable{JobMessageBase: scaleset.JobMessageBase{
			RunnerRequestID: id, OwnerName: owner, RepositoryName: "b", EventName: event, JobWorkflowRef: workflow,
		}}
	}
	err := p.Scale(t.Context(), &scaleset.RunnerScaleSetMessage{JobAvailableMessages: []*scaleset.JobAvailable{
		job(1, "a", "pull_request", ref), job(2, "a", "pull_request_target", ref),
		job(3, "fork", "workflow_dispatch", ref), job(4, "a", "workflow_dispatch", ref+"-branch"),
		job(5, "a", "workflow_dispatch", ""), job(6, "a", "workflow_dispatch", strings.Replace(ref, "fabric-actions", "other", 1)),
		job(7, "a", "workflow_dispatch", ref),
	}})
	if err != nil || len(p.acquired) != 1 || !p.acquired[7] {
		t.Fatalf("unexpected acquisition: %v %v", p.acquired, err)
	}
	if err := p.Scale(t.Context(), &scaleset.RunnerScaleSetMessage{JobAssignedMessages: []*scaleset.JobAssigned{
		{JobMessageBase: scaleset.JobMessageBase{RunnerRequestID: 6}},
	}}); err == nil {
		t.Fatal("accepted assignment for a different request")
	}
	err = p.Scale(t.Context(), &scaleset.RunnerScaleSetMessage{JobCompletedMessages: []*scaleset.JobCompleted{
		{JobMessageBase: scaleset.JobMessageBase{RunnerRequestID: 7}},
	}})
	if err != nil || len(p.acquired) != 0 {
		t.Fatal("kept completed authorization")
	}
	if err := p.Scale(t.Context(), &scaleset.RunnerScaleSetMessage{Statistics: &scaleset.RunnerScaleSetStatistic{TotalAssignedJobs: 1}}); err == nil {
		t.Fatal("started on unverified assignment count")
	}
}

func TestDirectAssignmentHasItsOwnVerifiedJobIdentity(t *testing.T) {
	p := pool{repo: "a/b", workflow: "ci.yml", active: make(map[string]*runner)}
	job := scaleset.JobMessageBase{
		OwnerName: "a", RepositoryName: "b", EventName: "workflow_dispatch",
		JobWorkflowRef: "a/b/.github/workflows/ci.yml@refs/heads/main", WorkflowRunID: 42, JobID: "check",
	}
	assign := func(base scaleset.JobMessageBase) error {
		return p.Scale(t.Context(), &scaleset.RunnerScaleSetMessage{
			JobAssignedMessages: []*scaleset.JobAssigned{{JobMessageBase: base}},
			Statistics:          &scaleset.RunnerScaleSetStatistic{TotalAssignedJobs: 1},
		})
	}
	for _, change := range []func(*scaleset.JobMessageBase){
		func(j *scaleset.JobMessageBase) { j.WorkflowRunID = 0 },
		func(j *scaleset.JobMessageBase) { j.JobID = "" },
		func(j *scaleset.JobMessageBase) { j.EventName = "pull_request" },
		func(j *scaleset.JobMessageBase) { j.OwnerName = "fork" },
		func(j *scaleset.JobMessageBase) { j.RepositoryName = "other" },
		func(j *scaleset.JobMessageBase) { j.JobWorkflowRef += "-other" },
		func(j *scaleset.JobMessageBase) { j.RunnerRequestID = 1 },
	} {
		bad := job
		change(&bad)
		if assign(bad) == nil || len(p.direct) != 0 {
			t.Fatalf("untrusted assignment %#v", bad)
		}
	}
	for range 2 {
		if err := assign(job); err != nil || len(p.direct) != 1 {
			t.Fatalf("direct assignment: %v", err)
		}
	}
	start := func(base scaleset.JobMessageBase) error {
		return p.Scale(t.Context(), &scaleset.RunnerScaleSetMessage{JobStartedMessages: []*scaleset.JobStarted{{JobMessageBase: base}}})
	}
	other := job
	other.WorkflowRunID++
	if start(other) == nil {
		t.Fatal("different run used the same job")
	}
	other = job
	other.JobID = "other"
	if start(other) == nil || start(job) != nil {
		t.Fatal("start did not match verified job")
	}
	if err := p.Scale(t.Context(), &scaleset.RunnerScaleSetMessage{
		JobCompletedMessages: []*scaleset.JobCompleted{{JobMessageBase: job}},
	}); err != nil || start(job) == nil {
		t.Fatal("completion did not retire the direct assignment")
	}
}
