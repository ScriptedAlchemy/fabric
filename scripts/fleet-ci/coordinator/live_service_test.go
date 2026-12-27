package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/actions/scaleset"
)

const serviceState = "FABRIC_LIVE_SERVICE_STATE"

// serviceDispatcher is the process the service runs: the real dispatcher and holders with one job at a stand-in GitHub.
// It knows nothing of an earlier process but what is in the state directory.
func serviceDispatcher(t *testing.T, c spanConfig, dir string) *dispatcher {
	p := hostPool()
	p.setID = c.SetID
	github := newFakeGitHub(p)
	github.set.Statistics = &scaleset.RunnerScaleSetStatistic{TotalAssignedJobs: 1}
	d, err := newDispatcher(p, c, dir, func() {})
	if err != nil {
		t.Fatal(err)
	}
	d.next = newGeneration(c, p.platform, append(append([]string{}, runnerCommand[:3]...), "--", "/bin/sh", "-c", "sleep 600"))
	d.client, d.session, d.max = github, github, func(int) {}
	watch := &hostWatch{}
	go watch.follow(t.Context(), c)
	d.hosts = watch.read
	return d
}

func TestServiceProcess(t *testing.T) {
	dir := os.Getenv(serviceState)
	if dir == "" {
		t.Skip("runs only as the service of TestAServiceRestartKeepsARunningJob")
	}
	d := serviceDispatcher(t, readSpanConfig(t), dir)
	for {
		if err := d.Scale(t.Context(), nil); err != nil {
			t.Log(err)
		}
		time.Sleep(time.Second)
	}
}

// hostPool is the pool whose guests this machine runs.
func hostPool() pool {
	pools := livePools()
	return pools[slices.IndexFunc(pools[:], func(p pool) bool { return p.platform == "linux/"+runtime.GOARCH })]
}

func readSpanConfig(t *testing.T) spanConfig {
	path := os.Getenv("FABRIC_LIVE_SPAN_TEST")
	if path == "" {
		t.Skip("needs FABRIC_LIVE_SPAN_TEST")
	}
	data, err := os.ReadFile(path)
	var c spanConfig
	if err != nil || json.Unmarshal(data, &c) != nil || !c.valid() {
		t.Fatalf("invalid Span configuration, error %v", err)
	}
	return c
}

// TestAServiceRestartKeepsARunningJob installs the shipped unit under another name, with only its program and paths
// changed, and restarts it with systemctl while a job runs on a real Span. FABRIC_LIVE_SPAN_UNIT names the unit file.
func TestAServiceRestartKeepsARunningJob(t *testing.T) {
	source := os.Getenv("FABRIC_LIVE_SPAN_UNIT")
	if source == "" {
		t.Skip("needs FABRIC_LIVE_SPAN_UNIT and FABRIC_LIVE_SPAN_TEST")
	}
	readSpanConfig(t)
	unit, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp("/tmp", "live")
	if err != nil {
		t.Fatal(err)
	}
	text := regexp.MustCompile(`(?m)^(WorkingDirectory|EnvironmentFile|After)=.*\n`).ReplaceAllString(string(unit), "")
	text = regexp.MustCompile(`(?m)^ExecStart=.*$`).ReplaceAllString(text, "Environment="+serviceState+"="+dir+
		"\nEnvironment=FABRIC_LIVE_SPAN_TEST="+os.Getenv("FABRIC_LIVE_SPAN_TEST")+"\nExecStart="+program+" -test.run ^TestServiceProcess$ -test.timeout 0")
	const name = "fabric-ci-live-restart-test.service"
	file := filepath.Join(os.Getenv("HOME"), ".config", "systemd", "user", name)
	systemctl := func(args ...string) string {
		t.Helper()
		out, err := exec.Command("systemctl", append([]string{"--user"}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("systemctl %v: %v %s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	if err := os.WriteFile(file, []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = exec.Command("systemctl", "--user", "stop", name).Run()
		_ = exec.Command("pkill", "-f", " span "+dir+"/").Run()
		os.Remove(file)
		_ = exec.Command("systemctl", "--user", "daemon-reload").Run()
		os.RemoveAll(dir)
	})
	systemctl("daemon-reload")
	systemctl("start", name)
	runs := func(held []heldSpan) bool {
		return len(held) == 1 && held[0].status != nil && len(held[0].status.Jobs) == 1
	}
	before := until(t, spanDir(dir), runs)[0]
	process := systemctl("show", "--property=MainPID", "--value", name)
	systemctl("restart", name)
	if again := systemctl("show", "--property=MainPID", "--value", name); again == process || again == "0" {
		t.Fatalf("process %s became %s", process, again)
	}
	// Long enough for the new process to read everything and to start a runner if it wanted to.
	time.Sleep(20 * time.Second)
	held, err := spanDir(dir).list()
	if err != nil || !runs(held) || held[0].name != before.name {
		t.Fatalf("after the restart: %+v, error %v", held, err)
	}
	for id, job := range before.status.Jobs {
		if now, known := held[0].status.Jobs[id]; !known || now.Done || !now.Started.Equal(job.Started) {
			t.Fatalf("the job was %+v and is %+v", job, now)
		}
	}
	t.Logf("%s kept its job through the restart of process %s", before.name, process)
}
