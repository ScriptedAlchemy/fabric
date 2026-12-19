package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/actions/scaleset"
	"github.com/google/uuid"
)

func (c config) command(ctx context.Context, jit string) *exec.Cmd {
	args := []string{c.cli}
	switch {
	case c.span:
		args = append(args, "span", "--provider", c.providers[0], "--provider", c.providers[1])
	case len(c.providers) > 0:
		args = append(args, "run", "--no-project", "--on", c.providers[0])
	default:
		args = append(args, "run", "--no-project", "--preset", "fleet")
	}
	args = append(args, "--network", "direct", "--image", c.image, "--platform", c.platform,
		"--cpus", strconv.Itoa(c.cpus), "--memory-mib", strconv.Itoa(c.memory), "--deadline", "5m")
	if !c.probe {
		args = append(args, "--stdin")
	}
	args = append(args, "--", "/usr/local/bin/start-runner")
	if c.span {
		args = append(args, "--span")
	}
	if c.probe {
		args = append(args, "--probe")
	}
	cmd := exec.CommandContext(ctx, c.node, args...)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if !c.probe {
		cmd.Stdin = strings.NewReader(jit + "\n")
	}
	cmd.Env = []string{}
	for _, key := range []string{"HOME", "PATH", "TMPDIR", "FABRIC_HOME", "FABRIC_NATIVE_IMAGE_DIR", "UNKERNEL_BUILD_DIR", "DOCKER_CONFIG", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"} {
		if value, ok := os.LookupEnv(key); ok {
			cmd.Env = append(cmd.Env, key+"="+value)
		}
	}
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = 30 * time.Second
	return cmd
}

func (c config) run(ctx context.Context, jit string) error {
	return c.command(ctx, jit).Run()
}

type runner struct {
	cancel  context.CancelFunc
	done    chan struct{}
	started bool
}

type pool struct {
	max, target int
	active      map[string]*runner
	acquire     func(context.Context, []int64) ([]int64, error)
	jit         func(context.Context, string) (*scaleset.RunnerScaleSetJitRunnerConfig, error)
	remove      func(context.Context, int64) error
	run         func(context.Context, string) error
}

func (p *pool) stop() {
	for _, r := range p.active {
		r.cancel()
	}
	for _, r := range p.active {
		<-r.done
	}
	clear(p.active)
}

func (p *pool) start(ctx context.Context) error {
	name := "fabric-" + uuid.NewString()
	jit, err := p.jit(ctx, name)
	if err != nil {
		return fmt.Errorf("create runner configuration: %w", err)
	}
	if jit == nil || jit.EncodedJITConfig == "" || strings.ContainsAny(jit.EncodedJITConfig, "\r\n") {
		return errors.New("invalid just-in-time runner configuration")
	}
	life, cancel := context.WithCancel(ctx)
	r := &runner{cancel: cancel, done: make(chan struct{})}
	p.active[name] = r
	fmt.Fprintln(os.Stderr, "Starting", name)
	go func() {
		defer close(r.done)
		defer cancel()
		if err := p.run(life, jit.EncodedJITConfig); err != nil {
			if life.Err() == nil {
				fmt.Fprintf(os.Stderr, "%s stopped: %v\n", name, err)
			}
			if ref := jit.Runner; ref != nil && ref.Name == name && ref.ID > 0 {
				cleanup, stop := context.WithTimeout(context.Background(), 30*time.Second)
				defer stop()
				if err := p.remove(cleanup, int64(ref.ID)); err != nil && !errors.Is(err, scaleset.NotFoundError) && !errors.Is(err, scaleset.RunnerNotFoundError) {
					fmt.Fprintf(os.Stderr, "Could not remove runner %s (ID %d)\n", name, ref.ID)
				}
			}
		}
	}()
	return nil
}

func (p *pool) Scale(ctx context.Context, msg *scaleset.RunnerScaleSetMessage) error {
	if msg == nil {
		msg = &scaleset.RunnerScaleSetMessage{}
	}
	if len(msg.JobAvailableMessages) > 0 {
		ids := make([]int64, 0, len(msg.JobAvailableMessages))
		for _, job := range msg.JobAvailableMessages {
			ids = append(ids, job.RunnerRequestID)
		}
		if _, err := p.acquire(ctx, ids); err != nil {
			return err
		}
	}
	for _, job := range msg.JobStartedMessages {
		if r := p.active[job.RunnerName]; r != nil {
			r.started = true
			fmt.Fprintf(os.Stderr, "Runner %s started job %s\n", job.RunnerName, job.JobID)
		}
	}
	for _, job := range msg.JobCompletedMessages {
		if r := p.active[job.RunnerName]; r != nil {
			fmt.Fprintf(os.Stderr, "Runner %s finished job %s (%s)\n", job.RunnerName, job.JobID, job.Result)
			r.cancel()
			<-r.done
			delete(p.active, job.RunnerName)
			p.target = max(0, p.target-1)
		}
	}
	if msg.Statistics != nil {
		p.target = min(p.max, msg.Statistics.TotalAssignedJobs)
	}
	for name, r := range p.active {
		if r.started {
			continue
		}
		select {
		case <-r.done:
			delete(p.active, name)
		default:
		}
	}
	if p.target == 0 {
		p.stop()
	}
	for len(p.active) < p.target {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := p.start(ctx); err != nil {
			return err
		}
	}
	return nil
}
