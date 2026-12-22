package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/actions/scaleset"
	"github.com/actions/scaleset/listener"
)

const (
	liveTick = 5 * time.Second
	// A member takes another runner while its kernel measures this much idle. A new runner counts in full until it
	// has had time to show its use.
	runnerCPUs       = 4
	runnerMemoryMiB  = 8192
	reserveMemoryMiB = 4096
	settleTime       = time.Minute
	// A Span takes no job that its providers might end. The next one opens well before that.
	stopAfter    = spanLifetime - finishWithin
	replaceAfter = stopAfter - 2*spanStartup
	// A member that came back joins with a new Span, at most this often.
	rejoinAfter  = 10 * time.Minute
	reopenAfter  = 10 * time.Second
	liveVariable = "FABRIC_LIVE_SPAN"
	// GitHub hands over every job at once. Measured room decides when each one starts.
	everyJob = 1000
)

type liveConfig struct {
	Repository string      `json:"repository"`
	ARM64      *spanConfig `json:"arm64,omitempty"`
	X64        *spanConfig `json:"x64,omitempty"`
}

func loadLiveConfig(path string) (liveConfig, error) {
	var c liveConfig
	if err := readPrivateConfig(path, &c); err != nil {
		return c, err
	}
	if !validRepository(c.Repository) || c.ARM64 == nil && c.X64 == nil {
		return c, errors.New("the live configuration needs an owner/repository and at least one Span")
	}
	for _, span := range []*spanConfig{c.ARM64, c.X64} {
		if span != nil && !span.valid() {
			return c, errors.New("each live Span needs a set ID, absolute Fabric and home paths, a pinned image, an origin, other members and a size")
		}
	}
	return c, nil
}

// liveRunner is the saved state of one runner. Its phase is mint until GitHub has confirmed the registration, dispatch
// once the Span may have started it, and unused when it has ended and GitHub may still list it.
type liveRunner struct {
	marker
	Span string
}

type spans interface {
	list() ([]heldSpan, error)
	open(generation) error
	start(string, StartRequest) error
	forget(name, id string) error
	drain(string) error
}

type liveClient interface {
	scaleSets
	runnerAPI
}

type keptRunner struct {
	retryAt time.Time
	busy    bool // GitHub still counts its job as running.
}

type dispatcher struct {
	mu      sync.Mutex
	pool    pool
	next    generation // The Span to run now, without its open time.
	dir     string
	spans   spans
	now     func() time.Time
	ready   func(context.Context, spanConfig) ([]string, error)
	wake    func()
	client  liveClient
	session listener.Client
	max     func(int)

	upAt       atomic.Int64 // When the Span was last seen able to take work, or zero while it is down.
	opened     time.Time
	openFailed int
	lookAgain  time.Time
	kept       map[string]keptRunner // Ended runners GitHub would not remove yet.
	holdUntil  time.Time             // Set when a runner failed to run, so a broken launcher cannot burn registrations.
	readAt     time.Time             // When GitHub's counts were read, or zero once a runner has ended since.
	waiting    int
}

func (d *dispatcher) setUp(up bool) {
	at := int64(0)
	if up {
		at = d.now().UnixMilli()
	}
	if old := d.upAt.Swap(at); (old == 0) != (at == 0) {
		log.Printf("%s live Span up: %t", d.pool.label, up)
		d.wake()
	}
}

func (d *dispatcher) path(name string) string { return filepath.Join(d.dir, name+".json") }

func (d *dispatcher) runners() ([]liveRunner, error) {
	files, err := filepath.Glob(filepath.Join(d.dir, d.pool.label+"-*.json"))
	if err != nil {
		return nil, err
	}
	var runners []liveRunner
	for _, file := range files {
		data, err := os.ReadFile(file)
		var r liveRunner
		if err != nil || json.Unmarshal(data, &r) != nil || !runnerNamed(d.pool, r.Name) || d.path(r.Name) != file ||
			r.SetID != d.pool.setID || !slices.Contains([]string{"mint", "dispatch", "unused"}, r.Phase) {
			return nil, errors.New("invalid private runner state")
		}
		runners = append(runners, r)
	}
	return runners, nil
}

// settle compares the saved runners with what the Spans run. It returns how many of GitHub's assigned jobs have a
// runner, counting those GitHub has not yet ended for a lost runner.
func (d *dispatcher) settle(ctx context.Context, held []heldSpan) (covered int, err error) {
	runners, err := d.runners()
	if err != nil {
		return 0, err
	}
	for _, r := range runners {
		if r.Phase == "dispatch" {
			at := slices.IndexFunc(held, func(s heldSpan) bool { return s.name == r.Span })
			var job SpanJob
			known := false
			if at >= 0 {
				if held[at].status == nil {
					covered++
					continue
				}
				job, known = held[at].status.Jobs[r.Name]
			}
			switch {
			case known && !job.Done:
				covered++
				continue
			case at < 0:
				log.Printf("runner %s lost with Span %s", r.Name, r.Span)
			case !known:
				log.Printf("runner %s never reached Span %s", r.Name, r.Span)
			case job.Lost:
				log.Printf("runner %s on %s was lost or killed", r.Name, job.Member)
			default:
				log.Printf("runner %s on %s exited %d", r.Name, job.Member, job.Code)
			}
			if known && !job.Lost && job.Code != 0 {
				d.holdUntil = d.now().Add(retrySlotAfter)
			}
			r.Phase = "unused"
			if err := writePrivate(d.path(r.Name), r); err != nil {
				return 0, errors.New("save private runner state")
			}
			if known {
				_ = d.spans.forget(r.Span, r.Name)
			}
			d.readAt = time.Time{}
		}
		// A mint found here was cut short before its runner could start.
		kept := d.kept[r.Name]
		if !d.now().Before(kept.retryAt) {
			err := removeUnused(ctx, d.client, r.marker)
			kept = keptRunner{busy: errors.Is(err, errJobRunning)}
			if err != nil {
				log.Printf("runner %s: %s", r.Name, err)
				kept.retryAt = d.now().Add(retrySlotAfter)
			}
			d.kept[r.Name] = kept
		}
		if kept.busy {
			covered++
		}
		if !kept.retryAt.IsZero() {
			continue
		}
		delete(d.kept, r.Name)
		if err := os.Remove(d.path(r.Name)); err != nil {
			return 0, errors.New("clear private runner state")
		}
		d.readAt = time.Time{}
	}
	return covered, nil
}

func (d *dispatcher) freshLoads(s heldSpan) map[string]MemberLoad {
	loads := map[string]MemberLoad{}
	if s.ready() {
		for name, load := range s.status.Loads {
			if d.now().Sub(load.At) < loadMaxAge {
				loads[name] = load
			}
		}
	}
	return loads
}

// current picks the Span that takes new work, retires older ones, and opens the next one when it is due.
func (d *dispatcher) current(ctx context.Context, held []heldSpan) *heldSpan {
	now := d.now()
	var current *heldSpan
	opening := false
	for i := range held {
		s := &held[i]
		d.opened = later(d.opened, s.Opened)
		if !s.ready() {
			opening = opening || now.Sub(s.Opened) < spanStartup+5*time.Minute
		} else if !s.status.Draining && now.Sub(s.Opened) >= stopAfter {
			d.retire(*s)
		} else if !s.status.Draining && len(d.freshLoads(*s)) > 0 {
			if current != nil {
				d.retire(*current)
			}
			current, opening = s, false
		}
	}
	if opening {
		return current
	}
	due := current == nil
	if current != nil {
		if current.Opened.Equal(d.opened) {
			d.openFailed = 0
		}
		age := now.Sub(current.Opened)
		due = current.Recipe != d.next.Recipe || age >= replaceAfter
		if !due && (age < rejoinAfter || len(d.freshLoads(*current)) == len(d.next.Config.Members)) {
			return current
		}
	}
	if now.Before(d.opened.Add(min(10*time.Minute, reopenAfter<<min(d.openFailed, 6)))) || now.Before(d.lookAgain) {
		return current
	}
	d.lookAgain = now.Add(reopenAfter)
	if current != nil {
		d.lookAgain = now.Add(heartbeat)
	}
	members, err := d.ready(ctx, d.next.Config)
	if err != nil {
		log.Printf("%s: %s", d.pool.label, err)
		return current
	}
	if len(members) == 0 {
		return current
	}
	if !due {
		loads := d.freshLoads(*current)
		if !slices.ContainsFunc(members, func(name string) bool { return loads[name].Name == "" }) {
			return current
		}
	}
	d.opened, d.openFailed = now, d.openFailed+1
	log.Printf("%s opens a live Span on %s", d.pool.label, strings.Join(members, ", "))
	next := d.next
	next.Members, next.Opened = members, now
	if err := d.spans.open(next); err != nil {
		log.Printf("%s could not open a live Span: %s", d.pool.label, err)
	}
	return current
}

func (d *dispatcher) retire(s heldSpan) {
	log.Printf("%s hands over from %s, which finishes %d runners", d.pool.label, s.name, len(s.status.Jobs))
	if err := d.spans.drain(s.name); err != nil {
		log.Printf("%s could not retire %s: %s", d.pool.label, s.name, err)
	}
}

// room is how many more runners a Span can start by its members' measured idle CPU and memory. Span gives each runner
// to the member with the most idle CPU, so the count ends when that member has no room.
func (d *dispatcher) room(s heldSpan, held []heldSpan) int {
	if d.now().Before(d.holdUntil) {
		return 0
	}
	type free struct{ cpus, memoryMiB float64 }
	members := map[string]*free{}
	for name, load := range d.freshLoads(s) {
		members[name] = &free{load.Idle, float64(load.AvailableMiB - reserveMemoryMiB)}
		// An older Span's guest on the same machine still uses part of it.
		for _, other := range held {
			if old, shared := d.freshLoads(other)[name]; shared && other.name != s.name {
				members[name].cpus -= float64(old.CPUs) - old.Idle
				members[name].memoryMiB -= float64(old.MemoryMiB - old.AvailableMiB)
			}
		}
	}
	take := func(member *free) {
		member.cpus -= runnerCPUs
		member.memoryMiB -= runnerMemoryMiB
	}
	idlest := func() *free {
		var best *free
		for _, member := range members {
			if best == nil || member.cpus > best.cpus || member.cpus == best.cpus && member.memoryMiB < best.memoryMiB {
				best = member
			}
		}
		return best
	}
	unplaced := 0
	for _, job := range s.status.Jobs {
		if job.Done || d.now().Sub(job.Started) >= settleTime {
			continue
		}
		if member := members[job.Member]; member != nil {
			take(member)
		} else if job.Member == "" {
			unplaced++
		}
	}
	for count := -unplaced; ; count++ {
		best := idlest()
		if best == nil || best.cpus < runnerCPUs || best.memoryMiB < runnerMemoryMiB {
			return max(0, count)
		}
		take(best)
	}
}

func (d *dispatcher) launch(ctx context.Context, span string) error {
	r := liveRunner{marker: newRunner(d.pool, d.now()), Span: span}
	save := func() error {
		if err := writePrivate(d.path(r.Name), r); err != nil {
			return errors.New("save private runner state")
		}
		return nil
	}
	registration, err := mint(ctx, d.client, d.pool, &r.marker, save)
	if err != nil {
		return err
	}
	r.Phase = "dispatch"
	if err := save(); err != nil {
		return err
	}
	// The next tick learns from the Span whether an unanswered start arrived.
	if err := d.spans.start(span, StartRequest{ID: r.Name, Stdin: registration}); err != nil {
		log.Printf("runner %s start unconfirmed: %s", r.Name, err)
		return nil
	}
	log.Printf("runner %s sent to %s", r.Name, span)
	return nil
}

func (d *dispatcher) Scale(ctx context.Context, msg *scaleset.RunnerScaleSetMessage) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if err := d.reconcile(ctx, msg); err != nil {
		d.setUp(false)
		return err
	}
	return nil
}

func (d *dispatcher) reconcile(ctx context.Context, msg *scaleset.RunnerScaleSetMessage) error {
	held, err := d.spans.list()
	if err != nil {
		return err
	}
	covered, err := d.settle(ctx, held)
	if err != nil {
		return err
	}
	current := d.current(ctx, held)
	if current == nil {
		// Jobs stay queued at GitHub until a Span is back.
		d.max(0)
		d.setUp(false)
		return ctx.Err()
	}
	d.max(everyJob)
	d.setUp(true)
	if msg != nil {
		if ids := availableJobs(msg, everyJob); len(ids) > 0 {
			acquireCtx, cancel := context.WithTimeout(ctx, requestTimeout)
			_, err := d.session.AcquireJobs(acquireCtx, ids)
			cancel()
			if err != nil {
				return errors.New("GitHub job acquisition failed")
			}
		}
	}
	room := d.room(*current, held)
	if msg == nil && (d.waiting == 0 || room == 0) && d.now().Sub(d.readAt) < heartbeat {
		return ctx.Err()
	}
	set, err := readSet(ctx, d.client, d.pool)
	if err != nil || set.Statistics == nil {
		return errors.New("assigned job count unavailable")
	}
	d.readAt = d.now()
	stats := set.Statistics
	// GitHub counts the job of a lost runner as running until it notices, and gives it no second runner.
	d.waiting = max(0, min(stats.TotalAssignedJobs-covered, stats.TotalAssignedJobs-stats.TotalRunningJobs))
	for ; d.waiting > 0 && room > 0; room-- {
		if err := d.launch(ctx, current.name); err != nil {
			return err
		}
		d.waiting--
	}
	return ctx.Err()
}

// liveSignal is the one value a CI run checks: use the live Span while Up is true and At is under three minutes old.
type liveSignal struct {
	At int64 `json:"at"`
	Up bool  `json:"up"`
}

func signalAt(pools []*dispatcher, now time.Time, stopping bool) liveSignal {
	signal := liveSignal{At: now.UnixMilli(), Up: !stopping}
	for _, d := range pools {
		at := d.upAt.Load()
		signal.Up = signal.Up && at > 0 && now.Sub(time.UnixMilli(at)) < 2*heartbeat
	}
	return signal
}

func newDispatcher(p pool, c spanConfig, dir string, wake func()) *dispatcher {
	return &dispatcher{pool: p, next: newGeneration(c, p.platform, runnerCommand), dir: dir, spans: spanDir(dir), now: time.Now, ready: readyMembers, wake: wake,
		kept: map[string]keptRunner{}}
}

func live(ctx context.Context, configPath, dir string) error {
	if err := privateDirectory(dir); err != nil {
		return errors.New("open private live state directory")
	}
	held, err := lock(filepath.Join(dir, "live.lock"))
	if err != nil {
		return errors.New("another live dispatcher owns the state")
	}
	defer held.Close()
	c, err := loadLiveConfig(configPath)
	if err != nil {
		return err
	}
	owner, err := listenerOwner()
	if err != nil {
		return err
	}
	wake := make(chan struct{}, 1)
	var pools []*dispatcher
	var workers sync.WaitGroup
	named := (config{}).pools()
	for i, span := range []*spanConfig{c.ARM64, c.X64} {
		if span == nil {
			continue
		}
		p := named[i]
		p.setID, p.image = span.SetID, span.Image
		stateDir := filepath.Join(dir, p.arch)
		if err := privateDirectory(stateDir); err != nil {
			return errors.New("open private live state directory")
		}
		d := newDispatcher(p, *span, stateDir, func() {
			select {
			case wake <- struct{}{}:
			default:
			}
		})
		pools = append(pools, d)
		f := follower{pool: p, repo: c.Repository, owner: owner, every: liveTick, now: d.now, mu: &d.mu, scaler: d,
			attach: func(client *scaleset.Client, session listener.Client, max func(int)) {
				d.client, d.session, d.max = client, session, max
			},
			down: func() { d.setUp(false) },
		}
		workers.Go(func() { f.follow(ctx) })
	}
	last := false
	publishLoop(ctx, wake, func(force, stopping bool) error {
		signal := signalAt(pools, time.Now(), stopping)
		if !force && signal.Up == last {
			return nil
		}
		publishCtx := ctx
		if stopping {
			publishCtx = context.WithoutCancel(ctx)
		}
		if err := publish(publishCtx, c.Repository, liveVariable, signal); err != nil {
			return err
		}
		last = signal.Up
		return nil
	})
	workers.Wait()
	return nil
}
