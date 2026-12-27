package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"maps"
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
	// A member takes another runner while its kernel measures as much idle as one runner may use, and while no running
	// one has a claim to those cores. A new runner's memory counts in full until its tests have had time to start.
	runnerCPUs       = 8
	runnerMemoryMiB  = 8192
	reserveMemoryMiB = 4096
	settleTime       = 3 * time.Minute
	// A Span takes no job that its providers might end. The next one opens well before that.
	stopAfter    = spanLifetime - finishWithin
	replaceAfter = stopAfter - 2*spanStartup
	// A member that came back or found room joins with a new Span, at most this often.
	rejoinAfter = 10 * time.Minute
	// Providers updated one after another cost one new Span, opened once none has changed for this long. An updated
	// provider keeps its old guests for an hour, which leaves the old Span's jobs time to end.
	updateSettles = 5 * time.Minute
	reopenAfter   = 10 * time.Second
	// A Span of an older recipe or Fabric version stops taking work when its replacement has waited this long to open beside it.
	yieldAfter   = 5 * time.Minute
	liveVariable = "FABRIC_LIVE_SPAN"
	// GitHub ends a queued job after this, so an older offer is void.
	offerLifetime = 24 * time.Hour
	// A runner that lasts this long has started. One that ends sooner without success has failed to.
	provenAfter = 30 * time.Second
	// The signal goes down when queued jobs have seen no start, or no member has had room, for this long.
	patience = 5 * time.Minute
	// A member or GitHub that keeps failing is tried again after a pause that doubles up to this.
	longestRetry = 15 * time.Minute
	hostMaxAge   = time.Minute
)

type liveConfig struct {
	Repository string      `json:"repository"`
	ARM64      *spanConfig `json:"arm64,omitempty"`
	X64        *spanConfig `json:"x64,omitempty"`
}

func (c liveConfig) spans() [2]*spanConfig { return [2]*spanConfig{c.ARM64, c.X64} }

func livePools() [2]pool {
	return [2]pool{
		{arch: "arm64", label: "fabric-live-arm64", platform: "linux/arm64"},
		{arch: "x64", label: "fabric-live-x64", platform: "linux/amd64"},
	}
}

func loadLiveConfig(path string, provision bool) (liveConfig, error) {
	var c liveConfig
	if err := readPrivateConfig(path, &c); err != nil {
		return c, err
	}
	if !validRepository(c.Repository) || c.ARM64 == nil && c.X64 == nil {
		return c, errors.New("the live configuration needs an owner/repository and at least one Span")
	}
	for _, span := range c.spans() {
		if span != nil && !(span.valid() && (provision && span.SetID == 0 || span.SetID > 0)) {
			return c, errors.New("each live Span needs a set ID, absolute Fabric and home paths, a pinned image, an origin, other members and a size")
		}
	}
	return c, nil
}

// provision finds or creates the scale set of each configured Span and saves its ID.
func provision(ctx context.Context, path string) error {
	c, err := loadLiveConfig(path, true)
	if err != nil {
		return err
	}
	client, err := githubClient(ctx, c.Repository, "provision", 0)
	if err != nil {
		return err
	}
	for i, span := range c.spans() {
		if span == nil {
			continue
		}
		p := livePools()[i]
		p.setID = span.SetID
		if span.SetID, err = provisionPool(ctx, client, p); err != nil {
			return fmt.Errorf("%s: %w", p.label, err)
		}
		fmt.Printf("%s=%d\n", p.label, span.SetID)
	}
	if err := writePrivate(path, c); err != nil {
		return errors.New("save the verified scale set IDs")
	}
	return nil
}

// liveRunner is the saved state of one runner. Its phase is mint until GitHub has confirmed the registration, dispatch
// once the Span may have started it, and unused when it has ended and GitHub may still list it.
type liveRunner struct {
	marker
	Span, Member string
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

type offer struct {
	ID int64
	At time.Time
}

// shortJobs run for seconds, mostly from a cache. No timing depends on their share of a member.
var shortJobs = []string{"image", "kernel", "linux-helpers"}

// isShort takes a job's name as GitHub shows it, such as "image (arm64, fabric-live-arm64)".
func isShort(name string) bool {
	job, _, _ := strings.Cut(name, " (")
	return slices.Contains(shortJobs, job)
}

// failure holds back a member whose runners do not start, every start while GitHub registers none, or one offer.
type failure struct {
	count int
	until time.Time
}

func (f failure) next(now time.Time) failure {
	return failure{f.count + 1, now.Add(min(longestRetry, retryAfter<<min(f.count, 8)))}
}

// github is the failure key for registrations. Every other key is a member.
const github = ""

type dispatcher struct {
	mu      sync.Mutex
	pool    pool
	next    generation // The Span to run now, without its open time.
	dir     string
	spans   spans
	now     func() time.Time
	hosts   func() hostSnapshot
	wake    func()
	client  liveClient
	session listener.Client
	max     func(int)

	upAt       atomic.Int64 // When jobs were last seen able to start, or zero while they are not.
	opened     time.Time
	builds     map[string]string // The last Fabric version seen on each machine under the Span.
	updatedAt  time.Time         // When one of them last changed.
	openFailed int
	// noRoom is since when no machine has had room for the Span that replaces an outdated one.
	noRoom     time.Time
	kept       map[string]time.Time // When to ask again about ended runners that GitHub would not remove.
	failing    map[string]failure
	proven     map[string]bool // Runners that have started, so their end says nothing about the launcher.
	short      map[string]bool // Runners that GitHub gave a short job.
	starting   int             // Runners sent to a Span that have not proven to run yet.
	readAt     time.Time       // When GitHub's counts were read, or zero once a runner has ended since.
	waiting    int
	available  int
	offers     []offer           // Jobs GitHub has offered that nobody has taken. Saved, because it offers each only once.
	refused    map[int64]failure // Offers from requests that failed. One that failed with others has no count.
	ableAt     time.Time         // When a member that starts its runners last had room.
	queuedAt   time.Time         // Since when jobs have waited, or zero while none do.
	progressAt time.Time         // When a runner last proved to run.
}

func (d *dispatcher) setUp(up bool) {
	at := int64(0)
	if up {
		at = d.now().UnixMilli()
	}
	if old := d.upAt.Swap(at); (old == 0) != (at == 0) {
		log.Printf("%s takes jobs: %t", d.pool.label, up)
		d.wake()
	}
}

func (d *dispatcher) path(name string) string { return filepath.Join(d.dir, name+".json") }

func (d *dispatcher) failed(key string) {
	f := d.failing[key]
	if d.now().Before(f.until) {
		return // Several runners sent at once fail for one reason.
	}
	d.failing[key] = f.next(d.now())
}

func (d *dispatcher) succeeded(r liveRunner) {
	if !d.proven[r.Name] {
		d.proven[r.Name] = true
		d.progressAt = d.now()
		delete(d.failing, r.Member)
	}
}

func (d *dispatcher) runners(held []heldSpan) ([]liveRunner, error) {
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
			name := strings.TrimSuffix(filepath.Base(file), ".json")
			if err := setAside(file); err != nil {
				return nil, err
			}
			if !runnerNamed(d.pool, name) {
				continue
			}
			r = d.rebuilt(name, held)
			if err := writePrivate(file, r); err != nil {
				return nil, errors.New("save private runner state")
			}
		}
		runners = append(runners, r)
	}
	return runners, nil
}

// setAside keeps a file that cannot be used for the operator to read, out of the way of everything else.
func setAside(file string) error {
	if err := os.Rename(file, file+".bad"); err != nil {
		return fmt.Errorf("%s cannot be used or set aside: %w", file, err)
	}
	log.Printf("%s cannot be used. It is now %s.bad", file, file)
	return nil
}

// rebuilt is the state of a runner whose file was lost. Its name says whether a Span has it. A Span that does not answer
// may have it.
func (d *dispatcher) rebuilt(name string, held []heldSpan) liveRunner {
	r := liveRunner{marker: marker{Name: name, SetID: d.pool.setID, Phase: "unused", At: d.now()}}
	for _, s := range held {
		if s.status == nil {
			r.Phase, r.Span = "dispatch", s.name
		} else if job, known := s.status.Jobs[name]; known {
			r.Phase, r.Span, r.Member = "dispatch", s.name, job.Member
			break
		}
	}
	return r
}

// settle compares the saved runners with what the Spans run. It returns how many of GitHub's assigned jobs have a
// runner, counting those GitHub has not yet ended for a lost runner.
func (d *dispatcher) settle(ctx context.Context, held []heldSpan) (covered int, err error) {
	runners, err := d.runners(held)
	if err != nil {
		return 0, err
	}
	d.starting = 0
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
			if known && (!job.Done && d.now().Sub(job.Started) >= provenAfter || job.Done && !job.Lost && job.Code == 0) {
				d.succeeded(r)
			} else if at >= 0 && (!known || job.Done) && !d.proven[r.Name] && r.Member != "" {
				d.failed(r.Member)
			}
			switch {
			case known && !job.Done:
				covered++
				if !d.proven[r.Name] {
					d.starting++
				}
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
			if known && (job.Lost || job.Code != 0) && job.Tail != "" {
				log.Printf("runner %s ended with %q", r.Name, job.Tail)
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
		// Until GitHub has let go of a runner, its job may count as running and gets no other.
		if d.now().Before(d.kept[r.Name]) {
			covered++
			continue
		}
		if err := removeUnused(ctx, d.client, r.marker); err != nil {
			log.Printf("runner %s: %s", r.Name, err)
			d.kept[r.Name] = d.now().Add(retryAfter)
			covered++
			continue
		}
		delete(d.kept, r.Name)
		delete(d.proven, r.Name)
		delete(d.short, r.Name)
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

// updated tells whether a provider under the Span runs another Fabric version than when the Span opened. Its guests there
// belong to a replaced build, which ends them within the hour.
func (d *dispatcher) updated(s heldSpan) bool {
	changed := false
	for name, build := range d.hosts().builds(s.generation) {
		if d.builds[name] != build {
			d.builds[name], d.updatedAt = build, d.now()
		}
		changed = changed || s.Builds[name] != build
	}
	return changed && d.now().Sub(d.updatedAt) >= updateSettles
}

// current picks the Span that takes new work, retires older ones, and opens the next one when it is due.
func (d *dispatcher) current(held []heldSpan) *heldSpan {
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
	outdated := current != nil && (d.updated(*current) || current.Recipe != d.next.Recipe)
	if opening {
		// The guests of a replaced build end within the hour. Where theirs is the room the next Span waits for, they
		// have to finish now.
		if outdated && now.Sub(d.opened) >= yieldAfter {
			d.retire(*current)
			return nil
		}
		return current
	}
	due := current == nil
	if current != nil {
		if current.Opened.Equal(d.opened) {
			d.openFailed = 0
		}
		age := now.Sub(current.Opened)
		due = outdated || age >= replaceAfter
		if !due && (age < rejoinAfter || len(d.freshLoads(*current)) == len(d.next.Config.Members)) {
			return current
		}
	}
	if now.Before(d.opened.Add(min(10*time.Minute, reopenAfter<<min(d.openFailed, 6)))) {
		return current
	}
	hosts := d.hosts()
	members := hosts.members(d.next.Config, now)
	if len(members) == 0 {
		// The old Span may hold the very room that is missing. A failed reading of the machines says nothing about it.
		if !outdated || now.Sub(hosts.at) >= hostMaxAge {
			d.noRoom = time.Time{}
		} else if d.noRoom.IsZero() {
			d.noRoom = now
		} else if now.Sub(d.noRoom) >= yieldAfter {
			d.retire(*current)
			return nil
		}
		return current
	}
	d.noRoom = time.Time{}
	if !due && len(members) <= len(d.freshLoads(*current)) {
		return current
	}
	d.opened, d.openFailed = now, d.openFailed+1
	log.Printf("%s opens a live Span on %s", d.pool.label, strings.Join(members, ", "))
	next := d.next
	next.Members, next.Opened = members, now
	next.Builds = hosts.builds(next)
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

// room is how many more runners each member of a Span can start by the idle CPU and memory its own kernel measures, or by
// its host's where other work leaves less.
func (d *dispatcher) room(s heldSpan, held []heldSpan) map[string]int {
	room := map[string]int{}
	hosts := d.hosts()
	for name, load := range d.freshLoads(s) {
		host := hosts.machines[name]
		if d.now().Before(d.failing[name].until) || d.now().Sub(hosts.at) >= hostMaxAge || !host.open() {
			continue
		}
		// The disk is the limit here, not the CPUs. Another job would push all of them into their time limits.
		if load.Waiting > float64(load.CPUs)/8 {
			continue
		}
		cpus, memory := load.Idle, load.AvailableMiB-reserveMemoryMiB
		// An older Span's guest on the same machine still uses part of it.
		for _, other := range held {
			if old, shared := d.freshLoads(other)[name]; shared && other.name != s.name {
				cpus -= float64(old.CPUs) - old.Idle
				memory -= old.MemoryMiB - old.AvailableMiB
			}
		}
		if host.HostCPUPercent != nil {
			cpus = min(cpus, float64(host.Cores*(100-*host.HostCPUPercent))/100)
		}
		if host.HostAvailableMiB != nil {
			memory = min(memory, *host.HostAvailableMiB-reserveMemoryMiB)
		}
		unproven := false
		unclaimed := float64(load.CPUs)
		for id, job := range s.status.Jobs {
			// Which job a runner gets is known only once it has started. What a short one uses shows in the measured load.
			if job.Member != name || job.Done || d.short[id] {
				continue
			}
			unclaimed -= runnerCPUs
			if d.now().Sub(job.Started) < settleTime {
				cpus -= runnerCPUs
				memory -= runnerMemoryMiB
				unproven = unproven || !d.proven[id]
			}
		}
		// A job that waits for a download looks idle, and its tests want its cores back later.
		cpus = min(cpus, unclaimed)
		n := min(int(cpus/runnerCPUs), memory/runnerMemoryMiB)
		if d.failing[name].count > 0 {
			// One runner at a time shows whether the member works again.
			n = min(n, 1)
			if unproven {
				n = 0
			}
		}
		if n > 0 {
			room[name] = n
		}
	}
	return room
}

func (d *dispatcher) launch(ctx context.Context, span, member string) error {
	r := liveRunner{marker: newRunner(d.pool, d.now()), Span: span, Member: member}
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
	if err := d.spans.start(span, StartRequest{ID: r.Name, Member: member, Stdin: registration}); err != nil {
		log.Printf("runner %s start on %s unconfirmed: %s", r.Name, member, err)
		return nil
	}
	log.Printf("runner %s sent to %s in %s", r.Name, member, span)
	return nil
}

func (d *dispatcher) Scale(ctx context.Context, msg *scaleset.RunnerScaleSetMessage) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	open, err := d.reconcile(ctx, msg)
	if err != nil {
		// A short GitHub failure leaves the signal alone. A longer one lets it expire.
		return err
	}
	d.setUp(open && d.startsJobs())
	return nil
}

// remember saves the jobs a message offers before the message is acknowledged, and forgets those that are under way.
func (d *dispatcher) remember(msg *scaleset.RunnerScaleSetMessage) error {
	gone := map[int64]bool{}
	for _, job := range msg.JobAssignedMessages {
		gone[job.RunnerRequestID] = true
	}
	for _, job := range msg.JobStartedMessages {
		gone[job.RunnerRequestID] = true
		log.Printf("runner %s runs %s", job.RunnerName, job.JobDisplayName)
		if isShort(job.JobDisplayName) {
			d.short[job.RunnerName] = true
		}
	}
	for _, job := range msg.JobCompletedMessages {
		gone[job.RunnerRequestID] = true
	}
	offers := slices.DeleteFunc(slices.Clone(d.offers), func(o offer) bool { return gone[o.ID] })
	for _, job := range msg.JobAvailableMessages {
		if job == nil || job.RunnerRequestID <= 0 || slices.ContainsFunc(offers, func(o offer) bool { return o.ID == job.RunnerRequestID }) {
			continue
		}
		offers = append(offers, offer{job.RunnerRequestID, d.now()})
	}
	return d.saveOffers(offers)
}

func (d *dispatcher) offersPath() string { return filepath.Join(d.dir, "offers.json") }

func (d *dispatcher) saveOffers(offers []offer) error {
	offers = slices.DeleteFunc(offers, func(o offer) bool { return d.now().Sub(o.At) >= offerLifetime })
	if !slices.Equal(offers, d.offers) {
		if err := writePrivate(d.offersPath(), offers); err != nil {
			return errors.New("save offered jobs")
		}
	}
	d.offers = offers
	maps.DeleteFunc(d.refused, func(id int64, _ failure) bool {
		return !slices.ContainsFunc(offers, func(o offer) bool { return o.ID == id })
	})
	return nil
}

func (d *dispatcher) loadOffers() error {
	data, err := os.ReadFile(d.offersPath())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil || json.Unmarshal(data, &d.offers) != nil {
		d.offers = nil
		return setAside(d.offersPath())
	}
	for _, o := range d.offers {
		d.refused[o.ID] = failure{} // The last process may have taken it without seeing the answer.
	}
	return nil
}

// dueOffers picks the offers for one request: every new one, or else one from a request that failed, whose own pause is
// over. Such an offer goes alone, so it never holds up another job.
func (d *dispatcher) dueOffers() []int64 {
	var ids, retry []int64
	for _, o := range d.offers {
		if f, failed := d.refused[o.ID]; !failed {
			ids = append(ids, o.ID)
		} else if retry == nil && !d.now().Before(f.until) {
			retry = []int64{o.ID}
		}
	}
	if ids == nil {
		return retry
	}
	return ids
}

// take acquires up to so many of the offered jobs and returns how many runners they need beyond GitHub's last count.
func (d *dispatcher) take(ctx context.Context, most int) (int, error) {
	if d.failing[github].count > 0 {
		most = min(most, 1)
	}
	needed := 0
	for most > 0 {
		ids := d.dueOffers()
		ids = ids[:min(most, len(ids))]
		if len(ids) == 0 {
			break
		}
		requestCtx, cancel := context.WithTimeout(ctx, requestTimeout)
		taken, err := d.session.AcquireJobs(requestCtx, ids)
		cancel()
		if err != nil {
			log.Printf("%s: GitHub job acquisition failed for %v", d.pool.label, ids)
			for _, id := range ids {
				f := d.refused[id]
				if len(ids) == 1 {
					f = f.next(d.now())
				}
				d.refused[id] = f
			}
			break
		}
		most -= len(ids)
		if _, again := d.refused[ids[0]]; again {
			// The failed request may have taken it, and then GitHub's count already has it. The next count tells.
			d.readAt = time.Time{}
		} else {
			needed += len(taken)
		}
		if err := d.saveOffers(slices.DeleteFunc(slices.Clone(d.offers), func(o offer) bool { return slices.Contains(ids, o.ID) })); err != nil {
			return needed, err
		}
	}
	return needed, nil
}

// startsJobs reports whether a job routed here now can expect to start.
func (d *dispatcher) startsJobs() bool {
	now := d.now()
	return now.Sub(d.ableAt) < patience && (d.queuedAt.IsZero() || now.Sub(later(d.queuedAt, d.progressAt)) < patience)
}

// reconcile brings runners in line with GitHub's jobs. It reports whether a Span is open for work.
func (d *dispatcher) reconcile(ctx context.Context, msg *scaleset.RunnerScaleSetMessage) (bool, error) {
	if msg != nil {
		if err := d.remember(msg); err != nil {
			return false, err
		}
	}
	held, err := d.spans.list()
	if err != nil {
		return false, err
	}
	covered, err := d.settle(ctx, held)
	if err != nil {
		return false, err
	}
	current := d.current(held)
	if current == nil {
		// Jobs stay queued at GitHub, or offered here, until a Span is back.
		d.max(0)
		return false, ctx.Err()
	}
	room := d.room(*current, held)
	defer d.observe(room)
	free := maps.Clone(room)
	if d.now().Before(d.failing[github].until) {
		clear(free)
	}
	places := func() (n int) {
		for _, count := range free {
			n += count
		}
		return n
	}
	// GitHub takes an assigned job back when no runner comes for it, so it assigns only what can start now.
	defer func() { d.max(covered + places()) }()
	if msg == nil && (d.waiting == 0 && len(d.dueOffers()) == 0 || len(room) == 0) && d.now().Sub(d.readAt) < heartbeat {
		return true, ctx.Err()
	}
	set, err := readSet(ctx, d.client, d.pool)
	if err != nil || set.Statistics == nil {
		return true, errors.New("assigned job count unavailable")
	}
	d.readAt = d.now()
	stats := set.Statistics
	// GitHub counts the job of a lost runner as running until it notices, and gives it no second runner.
	d.waiting = max(0, min(stats.TotalAssignedJobs-covered, stats.TotalAssignedJobs-stats.TotalRunningJobs))
	d.available = stats.TotalAvailableJobs
	taken, err := d.take(ctx, places()-d.waiting)
	if err != nil {
		return true, err
	}
	d.waiting += taken
	for ; d.waiting > 0 && len(free) > 0; d.waiting-- {
		member := slices.MaxFunc(slices.Sorted(maps.Keys(free)), func(a, b string) int { return free[a] - free[b] })
		if err := d.launch(ctx, current.name, member); err != nil {
			log.Printf("%s: %s", d.pool.label, err)
			d.failed(github)
			clear(free)
			break
		}
		covered++
		d.starting++
		delete(d.failing, github)
		if free[member]--; free[member] == 0 {
			delete(free, member)
		}
	}
	return true, ctx.Err()
}

// observe records what the signal depends on: who had room, and since when jobs have waited for a start.
func (d *dispatcher) observe(room map[string]int) {
	// GitHub still counts a job it refused to give as available, unless the job is gone.
	queued := d.waiting > 0 || d.available > 0 || d.starting > 0 ||
		slices.ContainsFunc(d.offers, func(o offer) bool { return d.refused[o.ID].count == 0 })
	if !queued {
		d.queuedAt = time.Time{}
	} else if d.queuedAt.IsZero() {
		d.queuedAt = d.now()
	}
	for name := range room {
		// A member that failed has to prove itself first, unless no job is there to try it with.
		if !queued || d.failing[name].count == 0 {
			d.ableAt = d.now()
		}
	}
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

func newDispatcher(p pool, c spanConfig, dir string, wake func()) (*dispatcher, error) {
	d := &dispatcher{pool: p, next: newGeneration(c, p.platform, runnerCommand), dir: dir, spans: spanDir(dir), now: time.Now, wake: wake,
		builds: map[string]string{}, kept: map[string]time.Time{}, failing: map[string]failure{}, proven: map[string]bool{}, short: map[string]bool{}, refused: map[int64]failure{}}
	return d, d.loadOffers()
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
	c, err := loadLiveConfig(configPath, false)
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
	for i, span := range c.spans() {
		if span == nil {
			continue
		}
		p := livePools()[i]
		p.setID = span.SetID
		stateDir := filepath.Join(dir, p.arch)
		if err := privateDirectory(stateDir); err != nil {
			return errors.New("open private live state directory")
		}
		d, err := newDispatcher(p, *span, stateDir, func() {
			select {
			case wake <- struct{}{}:
			default:
			}
		})
		if err != nil {
			return err
		}
		pools = append(pools, d)
		f := follower{pool: p, repo: c.Repository, owner: owner, scaler: d,
			attach: func(client *scaleset.Client, session listener.Client, max func(int)) {
				d.client, d.session, d.max = client, session, max
			},
		}
		watch := &hostWatch{}
		d.hosts = watch.read
		workers.Go(func() { watch.follow(ctx, *span) })
		workers.Go(func() { f.follow(ctx) })
		workers.Go(func() { cancelStranded(ctx, c.Repository, d) })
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
		if err := publish(publishCtx, c.Repository, signal); err != nil {
			return err
		}
		last = signal.Up
		return nil
	})
	workers.Wait()
	return nil
}
