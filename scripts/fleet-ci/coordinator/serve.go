package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"maps"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/actions/scaleset"
	"github.com/actions/scaleset/listener"
)

const (
	heartbeat         = time.Minute
	publishRetryAfter = 5 * time.Second
)

func unitName(slot string) string { return "fabric-jit@" + slot + ".service" }

type unit struct {
	active, failed bool
	changed        time.Duration
}

func systemdUnit(ctx context.Context, slot string) (unit, error) {
	data, err := output(ctx, "systemctl", "--user", "show", "--all", "--property=LoadState,ActiveState,Job,StateChangeTimestampMonotonic", "--", unitName(slot))
	invalid := errors.New("worker unit state unavailable")
	if err != nil {
		return unit{}, invalid
	}
	fields := map[string]string{}
	for line := range strings.SplitSeq(strings.TrimSpace(string(data)), "\n") {
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			return unit{}, invalid
		}
		fields[key] = value
	}
	job, present := fields["Job"]
	if fields["LoadState"] != "loaded" || !present {
		return unit{}, invalid
	}
	changed, err := strconv.ParseUint(fields["StateChangeTimestampMonotonic"], 10, 53)
	if err != nil {
		return unit{}, invalid
	}
	state := unit{changed: time.Duration(changed) * time.Microsecond}
	switch fields["ActiveState"] {
	case "inactive":
	case "failed":
		state.failed = true
	case "activating", "active", "deactivating", "reloading", "refreshing", "maintenance":
		state.active = true
	default:
		return unit{}, invalid
	}
	state.active = state.active || (job != "" && job != "0")
	return state, nil
}

func activateUnit(ctx context.Context, slot string) error {
	_, err := output(ctx, "systemctl", "--user", "start", "--no-block", "--", unitName(slot))
	return err
}

type slotState struct {
	name         string
	occupied     bool
	stillInOffer bool
	heldDispatch *observation
	retryAt      time.Time
}

type placement struct {
	start             []string
	max, free, places int
}

// planSlots starts a guest for each assigned job without one. GitHub keeps counting a job whose guest
// died as assigned and running, so only the jobs that no runner has started can need a guest.
//
// Places are the jobs the pool can take in turn: one for each free slot, and one behind each guest a
// provider admitted. A slot taken by other work on the fleet can stay busy for hours and adds none.
func planSlots(slots []slotState, free, assigned, unstarted int, now time.Time) placement {
	var available []string
	covered, admitted, stillInOffer := 0, 0, 0
	for _, slot := range slots {
		if now.Before(slot.retryAt) {
			free = 0
		}
		if slot.occupied {
			if slot.heldDispatch == nil || !slot.heldDispatch.assignmentCleared {
				covered++
			}
			if slot.stillInOffer {
				stillInOffer++
			} else {
				admitted++
			}
		} else {
			available = append(available, slot.name)
		}
	}
	free = min(len(available), max(0, free-stillInOffer))
	pending := min(max(0, assigned-covered), unstarted)
	return placement{
		start: available[:min(free, pending)], max: covered + free,
		free: max(0, free-pending), places: free + admitted,
	}
}

type observation struct {
	marker            marker
	firstAbsent       time.Time
	checked           bool
	assignmentCleared bool
	unitChange        time.Duration
	failedChange      time.Duration
	failedUntil       time.Time
	startPending      time.Time
}

type poolRuntime struct {
	now      func() time.Time
	capacity func(context.Context, pool) (int, error)
	unit     func(context.Context, string) (unit, error)
	start    func(context.Context, string) error
	inspect  func(context.Context, string) fabricJob
}

type readiness struct {
	free, places int
	at           time.Time
}

type scaler struct {
	mu      sync.Mutex
	pool    pool
	dir     string
	rt      poolRuntime
	wake    func()
	ready   atomic.Pointer[readiness]
	seen    map[string]*observation
	client  scaleSets
	session listener.Client
	max     func(int)
}

func (s *scaler) slots(ctx context.Context) ([]slotState, error) {
	var slots []slotState
	for i := 1; i <= s.pool.limit; i++ {
		name := s.pool.slot(i)
		u, err := s.rt.unit(ctx, name)
		if err != nil {
			return nil, err
		}
		now := s.rt.now()
		m, err := readMarker(filepath.Join(s.dir, name+".json"), s.pool, now)
		if err != nil {
			return nil, err
		}
		seen := s.seen[name]
		if seen == nil {
			seen = &observation{}
			s.seen[name] = seen
		}
		if m != seen.marker {
			seen.marker, seen.firstAbsent, seen.checked = m, time.Time{}, false
			seen.assignmentCleared = false
		}
		if u.active {
			seen.startPending, seen.firstAbsent = time.Time{}, time.Time{}
		} else if u.failed && (seen.failedUntil.IsZero() || seen.failedChange != u.changed) {
			seen.failedUntil, seen.failedChange = now.Add(retrySlotAfter), u.changed
		}
		if u.active || seen.unitChange != u.changed {
			seen.assignmentCleared = false
		}
		seen.unitChange = u.changed
		slot := slotState{name: name, occupied: u.active || now.Before(seen.startPending), retryAt: seen.failedUntil}
		if !slot.occupied && m.Phase == "dispatch" {
			if seen.firstAbsent.IsZero() {
				seen.firstAbsent = now
			}
			if !seen.checked && m.FabricID != "" {
				job := s.rt.inspect(ctx, m.FabricID)
				seen.checked = job.settled() || job.guestGone(now)
			}
			slot.occupied = !seen.checked && now.Before(seen.firstAbsent.Add(guestHold))
			if slot.occupied {
				slot.heldDispatch = seen
			}
		}
		slot.stillInOffer = slot.occupied
		if u.active && m.Phase == "dispatch" && m.FabricID != "" {
			slot.stillInOffer = !s.rt.inspect(ctx, m.FabricID).admitted()
		}
		if m.Phase == "mint" || m.Phase == "unused" {
			slot.retryAt = later(slot.retryAt, m.At.Add(retrySlotAfter))
		}
		slots = append(slots, slot)
	}
	return slots, nil
}

func later(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

func (s *scaler) readReady() readiness {
	if r := s.ready.Load(); r != nil {
		return *r
	}
	return readiness{}
}

func (s *scaler) updateReady(free, places int, at time.Time) {
	old := s.ready.Swap(&readiness{free, places, at})
	if old == nil || old.free != free || old.places != places || old.at.IsZero() != at.IsZero() {
		s.wake()
	}
}

func (s *scaler) Scale(ctx context.Context, msg *scaleset.RunnerScaleSetMessage) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.reconcile(ctx, msg); err != nil {
		s.max(0)
		s.updateReady(0, 0, time.Time{})
		return err
	}
	return nil
}

func (s *scaler) reconcile(ctx context.Context, msg *scaleset.RunnerScaleSetMessage) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	slots, err := s.slots(ctx)
	if err != nil {
		return errors.New("worker state unavailable")
	}
	free, capacityErr := s.rt.capacity(ctx, s.pool)
	if capacityErr != nil {
		log.Printf("%s capacity unavailable", s.pool.label)
		free = 0
	}
	planAssigned := func() (placement, error) {
		set, err := readSet(ctx, s.client, s.pool)
		if err != nil || set.Statistics == nil || set.Statistics.TotalAssignedJobs < 0 {
			return placement{}, errors.New("assigned job count unavailable")
		}
		assigned := min(set.Statistics.TotalAssignedJobs, s.pool.limit)
		if assigned == 0 || (msg != nil && msg.MessageID == listener.InitialMessageID) {
			for _, slot := range slots {
				if slot.heldDispatch != nil {
					slot.heldDispatch.assignmentCleared = assigned == 0
				}
			}
		}
		unstarted := max(0, set.Statistics.TotalAssignedJobs-max(0, set.Statistics.TotalRunningJobs))
		plan := planSlots(slots, free, assigned, unstarted, s.rt.now())
		if capacityErr != nil {
			plan.places = 0
		}
		return plan, nil
	}
	plan, err := planAssigned()
	if err != nil {
		return err
	}
	if msg != nil {
		s.logJobs(msg)
		ids := availableJobs(msg, plan.free)
		if len(ids) != 0 {
			acquireCtx, cancel := context.WithTimeout(ctx, requestTimeout)
			_, err := s.session.AcquireJobs(acquireCtx, ids)
			cancel()
			if err != nil {
				return errors.New("GitHub job acquisition failed")
			}
			plan, err = planAssigned()
			if err != nil {
				return err
			}
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	s.max(plan.max)
	for _, name := range plan.start {
		seen := s.seen[name]
		seen.startPending = s.rt.now().Add(retrySlotAfter)
		seen.assignmentCleared = false
		if err := s.rt.start(ctx, name); err != nil {
			return errors.New("worker activation was not confirmed")
		}
		log.Printf("activated %s for %s", unitName(name), s.pool.label)
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	s.updateReady(plan.free, plan.places, s.rt.now())
	return nil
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

func (s *scaler) logJobs(msg *scaleset.RunnerScaleSetMessage) {
	for _, job := range msg.JobStartedMessages {
		if job != nil && runnerNamed(s.pool, job.RunnerName) {
			log.Printf("runner %s GitHub run %d request %d started", job.RunnerName, job.WorkflowRunID, job.RunnerRequestID)
		}
	}
	for _, job := range msg.JobCompletedMessages {
		if job != nil && runnerNamed(s.pool, job.RunnerName) {
			log.Printf("runner %s GitHub run %d request %d completed", job.RunnerName, job.WorkflowRunID, job.RunnerRequestID)
		}
	}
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

func (s *scaler) follower(repo, owner string) follower {
	return follower{pool: s.pool, repo: repo, owner: owner, every: heartbeat, now: s.rt.now, mu: &s.mu, scaler: s,
		attach: func(client *scaleset.Client, session listener.Client, max func(int)) {
			s.client, s.session, s.max = client, session, max
		},
		down: func() { s.updateReady(0, 0, time.Time{}) },
	}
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

type capacitySnapshot struct {
	At   int64          `json:"at"`
	Free map[string]int `json:"free"`
}

// The two repository variables runner routing reads. Both hold a capacitySnapshot.
const (
	freeVariable   = "FABRIC_RUNNER_CAPACITY"
	placesVariable = "FABRIC_RUNNER_PLACES"
)

func snapshotAt(pools []*scaler, now time.Time, stopping bool, count func(readiness) int) capacitySnapshot {
	value := capacitySnapshot{At: now.UnixMilli(), Free: map[string]int{}}
	for _, s := range pools {
		r := s.readReady()
		age := now.Sub(r.at)
		places := count(r)
		if stopping || age < 0 || age >= 2*heartbeat {
			places = 0
		}
		if places > 0 {
			value.At = min(value.At, r.at.UnixMilli())
		}
		value.Free[s.pool.label] = places
	}
	return value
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
			log.Printf("publish Fabric runner capacity failed: %q", err)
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
			// Runner routing trusts the last values for three minutes, so withdrawing them is worth repeating.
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

func serve(ctx context.Context, c config, owner, dir string) {
	wake := make(chan struct{}, 1)
	var pools []*scaler
	var workers sync.WaitGroup
	for _, p := range c.pools() {
		s := &scaler{pool: p, dir: dir, seen: map[string]*observation{},
			rt: poolRuntime{now: time.Now, capacity: fabricCapacity, unit: systemdUnit, start: activateUnit, inspect: inspectFabric},
			wake: func() {
				select {
				case wake <- struct{}{}:
				default:
				}
			},
		}
		pools = append(pools, s)
		workers.Go(func() { s.follower(c.Repository, owner).follow(ctx) })
	}
	last := map[string]map[string]int{}
	publishLoop(ctx, wake, func(force, stopping bool) error {
		publishCtx := ctx
		if stopping {
			publishCtx = context.WithoutCancel(ctx)
		}
		one := func(variable string, count func(readiness) int) error {
			value := snapshotAt(pools, time.Now(), stopping, count)
			if !force && maps.Equal(value.Free, last[variable]) {
				return nil
			}
			if err := publish(publishCtx, c.Repository, variable, value); err != nil {
				return err
			}
			last[variable] = value.Free
			return nil
		}
		return errors.Join(
			one(freeVariable, func(r readiness) int { return r.free }),
			one(placesVariable, func(r readiness) int { return r.places }))
	})
	workers.Wait()
}
