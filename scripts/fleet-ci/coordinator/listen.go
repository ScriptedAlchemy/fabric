package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/actions/scaleset"
	"github.com/actions/scaleset/listener"
)

const (
	heartbeat         = time.Minute
	publishRetryAfter = 5 * time.Second
)

func later(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

func availableJobs(msg *scaleset.RunnerScaleSetMessage, budget int) []int64 {
	var ids []int64
	seen := map[int64]bool{}
	for _, job := range msg.JobAvailableMessages {
		if len(ids) == budget {
			break
		}
		if job != nil && job.RunnerRequestID > 0 && !seen[job.RunnerRequestID] {
			ids = append(ids, job.RunnerRequestID)
			seen[job.RunnerRequestID] = true
		}
	}
	return ids
}

// follower keeps one scale set's message session open and calls its scaler for each message and on every tick.
type follower struct {
	pool        pool
	repo, owner string
	every       time.Duration
	now         func() time.Time
	mu          *sync.Mutex // Held by the scaler while it handles a message.
	scaler      listener.Scaler
	attach      func(*scaleset.Client, listener.Client, func(int))
	down        func()
}

func (s follower) listen(ctx context.Context) error {
	client, err := githubClient(ctx, s.repo, "listener", s.pool.setID)
	if err != nil {
		return err
	}
	if _, err := readSet(ctx, client, s.pool); err != nil {
		return err
	}
	sessionCtx, cancel := context.WithTimeout(ctx, requestTimeout)
	session, err := client.MessageSessionClient(sessionCtx, s.pool.setID, s.owner)
	cancel()
	if err != nil {
		return errors.New("open GitHub scale set session failed")
	}
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), requestTimeout)
		defer cancel()
		if session.Close(closeCtx) != nil {
			log.Printf("%s session close unconfirmed", s.pool.label)
		}
	}()
	bounded := boundedSession{session}
	l, err := listener.New(bounded, listener.Config{ScaleSetID: s.pool.setID})
	if err != nil {
		return errors.New("initialize GitHub listener failed")
	}
	s.attach(client, bounded, l.SetMaxRunners)
	return s.runSession(ctx, l.Run)
}

func (s follower) runSession(ctx context.Context, run func(context.Context, listener.Scaler) error) error {
	sessionCtx, stop := context.WithCancel(ctx)
	defer stop()
	result := make(chan error, 1)
	go func() {
		err := run(sessionCtx, s.scaler)
		stop()
		s.down()
		result <- err
	}()
	ticker := time.NewTicker(s.every)
	defer ticker.Stop()
	var healthy error
wait:
	for {
		select {
		case <-ctx.Done():
			break wait
		case <-result:
			result = nil
			break wait
		case <-ticker.C:
			if healthy = s.scaler.Scale(sessionCtx, nil); healthy != nil {
				break wait
			}
		}
	}
	stop()
	s.mu.Lock()
	s.down()
	s.mu.Unlock()
	if result != nil {
		<-result
	}
	if healthy != nil {
		return healthy
	}
	return errors.New("GitHub scale set session ended")
}

func (s follower) follow(ctx context.Context) {
	backoff := 5 * time.Second
	for ctx.Err() == nil {
		started := s.now()
		err := s.listen(ctx)
		if ctx.Err() != nil {
			return
		}
		log.Printf("%s: %s", s.pool.label, err)
		if s.now().Sub(started) >= heartbeat {
			backoff = 5 * time.Second
		}
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		backoff = min(heartbeat, backoff*2)
	}
}

func publish(ctx context.Context, repo, variable string, snapshot any) error {
	body, err := json.Marshal(snapshot)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	_, err = output(ctx, "gh", "variable", "set", variable, "--env", "fabric-ci-routing", "--repo", repo, "--body", string(body))
	if err != nil && ctx.Err() != nil {
		return ctx.Err()
	}
	if exit, ok := errors.AsType[*exec.ExitError](err); ok {
		if reason := strings.TrimSpace(string(exit.Stderr)); reason != "" {
			return errors.New(reason[:min(len(reason), 300)])
		}
	}
	return err
}

// publishLoop retries a failed publish once, then leaves it to the next heartbeat or change.
func publishLoop(ctx context.Context, wake <-chan struct{}, publish func(force, stopping bool) error) {
	var retry <-chan time.Time
	attempt := func(force, stopping bool) bool {
		err := publish(force, stopping)
		if err != nil {
			log.Printf("publish the live signal failed: %q", err)
			retry = time.After(publishRetryAfter)
		}
		return err == nil
	}
	ticker := time.NewTicker(heartbeat)
	defer ticker.Stop()
	attempt(true, true)
	for {
		select {
		case <-ctx.Done():
			// Runner routing trusts the last signal for three minutes, so withdrawing it is worth repeating.
			for range 3 {
				if attempt(true, true) {
					return
				}
				time.Sleep(publishRetryAfter)
			}
			return
		case <-ticker.C:
			attempt(true, false)
		case <-wake:
			attempt(false, false)
		case <-retry:
			attempt(true, false)
			retry = nil
		}
	}
}
