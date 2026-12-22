package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"testing/synctest"
	"time"

	"github.com/actions/scaleset"
	"github.com/actions/scaleset/listener"
)

func testPool() pool {
	p := (config{}).pools()[0]
	p.setID, p.limit = 17, 4
	return p
}

func testSet(p pool) *scaleset.RunnerScaleSet {
	return &scaleset.RunnerScaleSet{ID: p.setID, Name: p.label, RunnerGroupID: runnerGroup,
		Labels: []scaleset.Label{{Name: p.label, Type: "system"}}, RunnerSetting: scaleset.RunnerSetting{DisableUpdate: true},
		Statistics: &scaleset.RunnerScaleSetStatistic{}}
}

type fakeScaleSet struct {
	listener.Client
	set                                                *scaleset.RunnerScaleSet
	units                                              map[string]unit
	starts                                             []string
	acquisitions                                       [][]int64
	partial                                            int
	capacity                                           int
	max                                                int
	wake                                               int
	now                                                time.Time
	setErr, unitErr, startErr, capacityErr, acquireErr error
	inspect                                            fabricJob
}

func (f *fakeScaleSet) GetRunnerScaleSetByID(_ context.Context, _ int) (*scaleset.RunnerScaleSet, error) {
	return f.set, f.setErr
}

func (f *fakeScaleSet) AcquireJobs(_ context.Context, jobs []int64) ([]int64, error) {
	f.acquisitions = append(f.acquisitions, jobs)
	if f.acquireErr != nil {
		return nil, f.acquireErr
	}
	acquired := jobs[:min(f.partial, len(jobs))]
	f.set.Statistics.TotalAssignedJobs += len(acquired)
	return acquired, nil
}

func (f *fakeScaleSet) scaler(p pool, dir string) *scaler {
	return &scaler{pool: p, dir: dir, client: f, session: f, max: func(n int) { f.max = n }, wake: func() { f.wake++ },
		seen: map[string]*observation{}, rt: poolRuntime{
			now:      func() time.Time { return f.now },
			capacity: func(context.Context, pool) (int, error) { return f.capacity, f.capacityErr },
			unit:     func(_ context.Context, name string) (unit, error) { return f.units[name], f.unitErr },
			start: func(_ context.Context, name string) error {
				f.starts = append(f.starts, name)
				if f.startErr == nil {
					f.units[name] = unit{active: true}
				}
				return f.startErr
			},
			inspect: func(context.Context, string) fabricJob { return f.inspect },
		}}
}

func newFakeScaleSet(p pool) *fakeScaleSet {
	return &fakeScaleSet{set: testSet(p), units: map[string]unit{}, capacity: p.limit, now: time.Unix(1_800_000_000, 0).UTC()}
}

func scaleOK(t *testing.T, s *scaler, message *scaleset.RunnerScaleSetMessage) {
	t.Helper()
	if err := s.Scale(t.Context(), message); err != nil {
		t.Fatal(err)
	}
}

func jobAvailable(ids ...int64) *scaleset.RunnerScaleSetMessage {
	msg := &scaleset.RunnerScaleSetMessage{Statistics: &scaleset.RunnerScaleSetStatistic{}}
	for _, id := range ids {
		msg.JobAvailableMessages = append(msg.JobAvailableMessages, &scaleset.JobAvailable{JobMessageBase: scaleset.JobMessageBase{RunnerRequestID: id}})
	}
	return msg
}

func TestScaleSetDemandAndPartialAcquisition(t *testing.T) {
	p := testPool()
	f := newFakeScaleSet(p)
	s := f.scaler(p, t.TempDir())
	scaleOK(t, s, &scaleset.RunnerScaleSetMessage{MessageID: listener.InitialMessageID, Statistics: f.set.Statistics})
	scaleOK(t, s, nil)
	if len(f.starts) != 0 || f.max != 4 || s.readReady().free != 4 {
		t.Fatalf("empty queue got units %v, max %d, free %d", f.starts, f.max, s.readReady().free)
	}

	f.partial = 2
	burst := jobAvailable(101, 101, 102, 103, 104, 105)
	scaleOK(t, s, burst)
	if want := [][]int64{{101, 102, 103, 104}}; !reflect.DeepEqual(f.acquisitions, want) {
		t.Fatalf("offered %v, want %v", f.acquisitions, want)
	}
	if want := []string{"arm64-1", "arm64-2"}; !reflect.DeepEqual(f.starts, want) {
		t.Fatalf("started %v, want %v", f.starts, want)
	}
	f.partial = 0
	scaleOK(t, s, burst)
	scaleOK(t, s, nil)
	if len(f.starts) != 2 {
		t.Fatalf("duplicate and idle polls started %v", f.starts)
	}

	f.set.Statistics.TotalAssignedJobs = 0
	f.capacity = 0
	scaleOK(t, s, nil)
	if len(f.starts) != 2 || !f.units["arm64-1"].active || !f.units["arm64-2"].active || f.max != 2 || s.readReady().free != 0 {
		t.Fatalf("lower demand changed active slots: %v, max %d, free %d", f.units, f.max, s.readReady().free)
	}
	f.units["arm64-1"] = unit{}
	f.capacity = 4
	stale := &scaleset.RunnerScaleSetMessage{Statistics: &scaleset.RunnerScaleSetStatistic{TotalAssignedJobs: 4}}
	scaleOK(t, s, stale)
	if len(f.starts) != 2 || s.readReady().free != 3 {
		t.Fatalf("stale demand changed workers %v or free %d", f.starts, s.readReady().free)
	}
}

func TestScaleSetServesFreshDemandDuringUncertainHold(t *testing.T) {
	p := (config{}).pools()[1]
	p.setID, p.limit = 4, 2
	f := newFakeScaleSet(p)
	dir := t.TempDir()
	m := marker{Name: p.label + "-aaaaaaaaaaaaaaaaaaaaaaaa", Phase: "dispatch", FabricID: fabricTestID,
		SetID: p.setID, RunnerID: 7, At: f.now}
	if err := writePrivate(filepath.Join(dir, "x64-1.json"), m); err != nil {
		t.Fatal(err)
	}
	f.units["x64-1"] = unit{failed: true, changed: 1}
	f.inspect = fabricJob{ID: m.FabricID, State: "unknown", Finished: f.now.UnixMilli()}
	f.set.Statistics.TotalAssignedJobs = 1
	s := f.scaler(p, dir)
	scaleOK(t, s, jobAvailable(123))
	if len(f.starts) != 0 || len(f.acquisitions) != 0 || f.max != 1 || s.readReady().free != 0 {
		t.Fatalf("cooldown: acquired %v, started %v, max %d, free %d", f.acquisitions, f.starts, f.max, s.readReady().free)
	}

	f.now = f.now.Add(10 * time.Minute)
	f.set.Statistics.TotalAssignedJobs = 0
	f.capacity = 1
	scaleOK(t, s, nil)
	if s.readReady().free != 0 {
		t.Fatalf("held dispatch left %d free with one offered unit", s.readReady().free)
	}
	f.capacity = 2
	scaleOK(t, s, nil)
	f.partial = 1
	message := jobAvailable(123)
	scaleOK(t, s, message)
	if !reflect.DeepEqual(f.acquisitions, [][]int64{{123}}) || !reflect.DeepEqual(f.starts, []string{"x64-2"}) || f.max != 1 || s.readReady().free != 0 {
		t.Fatalf("fresh demand: acquired %v, started %v, max %d, free %d", f.acquisitions, f.starts, f.max, s.readReady().free)
	}
	scaleOK(t, s, message)
	scaleOK(t, s, nil)
	if len(f.acquisitions) != 1 || len(f.starts) != 1 || f.max != 1 || s.readReady().free != 0 {
		t.Fatalf("repeated demand: acquired %v, started %v, max %d, free %d", f.acquisitions, f.starts, f.max, s.readReady().free)
	}

	f.now = m.At.Add(guestHold - time.Second)
	scaleOK(t, s, nil)
	if f.max != 1 || s.readReady().free != 0 {
		t.Fatalf("before expiry: max %d, free %d", f.max, s.readReady().free)
	}
	f.now = f.now.Add(time.Second)
	scaleOK(t, s, nil)
	if len(f.starts) != 1 || f.max != 2 || s.readReady().free != 1 {
		t.Fatalf("at expiry: started %v, max %d, free %d", f.starts, f.max, s.readReady().free)
	}
}

func TestScaleSetForgetsClearedAssignment(t *testing.T) {
	for _, changed := range []string{"marker", "activity", "session"} {
		t.Run(changed, func(t *testing.T) {
			p := (config{}).pools()[1]
			p.setID, p.limit = 4, 2
			f := newFakeScaleSet(p)
			dir := t.TempDir()
			path := filepath.Join(dir, "x64-1.json")
			m := marker{Name: p.label + "-aaaaaaaaaaaaaaaaaaaaaaaa", Phase: "dispatch", FabricID: fabricTestID,
				SetID: p.setID, RunnerID: 7, At: f.now}
			if err := writePrivate(path, m); err != nil {
				t.Fatal(err)
			}
			s := f.scaler(p, dir)
			scaleOK(t, s, nil)
			if f.max != 1 || s.readReady().free != 1 {
				t.Fatalf("cleared assignment: max %d, free %d", f.max, s.readReady().free)
			}

			f.set.Statistics.TotalAssignedJobs = 1
			var msg *scaleset.RunnerScaleSetMessage
			switch changed {
			case "marker":
				m.RunnerID++
				if err := writePrivate(path, m); err != nil {
					t.Fatal(err)
				}
			case "activity":
				f.units["x64-1"] = unit{changed: 1}
			case "session":
				msg = &scaleset.RunnerScaleSetMessage{MessageID: listener.InitialMessageID, Statistics: f.set.Statistics}
			}
			scaleOK(t, s, msg)
			scaleOK(t, s, nil)
			if len(f.starts) != 0 || f.max != 2 || s.readReady().free != 1 {
				t.Fatalf("uncertain assignment: started %v, max %d, free %d", f.starts, f.max, s.readReady().free)
			}
		})
	}
}

func TestScaleSetReconnectChargesAnUncertainWorker(t *testing.T) {
	p := testPool()
	f := newFakeScaleSet(p)
	f.set.Statistics.TotalAssignedJobs = 2
	dir := t.TempDir()
	m := marker{Name: p.label + "-aaaaaaaaaaaaaaaaaaaaaaaa", Phase: "dispatch", FabricID: fabricTestID,
		SetID: p.setID, RunnerID: 21, At: f.now.Add(-time.Hour)}
	if err := writePrivate(filepath.Join(dir, "arm64-1.json"), m); err != nil {
		t.Fatal(err)
	}
	f.units["arm64-2"] = unit{active: true}
	s := f.scaler(p, dir)
	scaleOK(t, s, nil)
	f.now = f.now.Add(guestHold - time.Second)
	scaleOK(t, s, nil)
	if len(f.starts) != 0 {
		t.Fatalf("reconnect replaced uncertain or active workers: %v", f.starts)
	}
	f.now = f.now.Add(time.Second)
	scaleOK(t, s, nil)
	if want := []string{"arm64-1"}; !reflect.DeepEqual(f.starts, want) || !f.units["arm64-2"].active {
		t.Fatalf("expiry started %v, active units %v", f.starts, f.units)
	}
}

func TestScaleSetRechecksPendingDemandAfterFailure(t *testing.T) {
	p := testPool()
	f := newFakeScaleSet(p)
	f.set.Statistics.TotalAssignedJobs = 1
	s := f.scaler(p, t.TempDir())
	f.startErr = errors.New("start failed")
	if err := s.Scale(t.Context(), nil); err == nil || s.readReady().free != 0 || f.max != 0 {
		t.Fatalf("activation failure left a healthy pool: err %v, max %d, free %d", err, f.max, s.readReady().free)
	}
	f.startErr = nil
	f.units["arm64-1"] = unit{failed: true, changed: 1}
	scaleOK(t, s, nil)
	if len(f.starts) != 1 {
		t.Fatalf("retried without waiting: %v", f.starts)
	}
	f.now = f.now.Add(retrySlotAfter)
	scaleOK(t, s, nil)
	if want := []string{"arm64-1", "arm64-1"}; !reflect.DeepEqual(f.starts, want) {
		t.Fatalf("retry for pending work started %v", f.starts)
	}
}

func TestScaleSetCapacityAndSessionFailuresWithdrawReadiness(t *testing.T) {
	p := testPool()
	for _, failure := range []string{"unit", "statistics", "auth", "capacity", "acquire", "session"} {
		t.Run(failure, func(t *testing.T) {
			f := newFakeScaleSet(p)
			s := f.scaler(p, t.TempDir())
			scaleOK(t, s, nil)
			errFixture := errors.New("sensitive upstream response")
			var err error
			switch failure {
			case "unit":
				f.unitErr = errFixture
			case "statistics":
				f.set.Statistics = nil
			case "auth":
				f.setErr = errFixture
			case "capacity":
				f.capacityErr = errFixture
			case "acquire":
				f.acquireErr = errFixture
			case "session":
				err = s.follower("", "").runSession(t.Context(), func(context.Context, listener.Scaler) error { return errFixture })
			}
			if failure != "session" {
				err = s.Scale(t.Context(), jobAvailable(100))
			}
			if s.readReady().free != 0 || len(f.starts) != 0 || (failure != "capacity" && err == nil) || errors.Is(err, errFixture) {
				t.Fatalf("failure %s produced readiness %v, starts %v, error %v", failure, s.readReady(), f.starts, err)
			}
		})
	}
}

func TestSystemdWorkerStateHandlesEmptyJobProperty(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	if err := os.WriteFile(filepath.Join(dir, "systemctl"), []byte("#!/bin/sh\ncat \"$HOME/unit\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		state, job      string
		active, invalid bool
	}{
		{"inactive", "Job=\n", false, false},
		{"activating", "Job=\n", true, false},
		{"inactive", "Job=42\n", true, false},
		{"inactive", "Job=0\n", false, false},
		{"inactive", "", false, true},
	} {
		data := "LoadState=loaded\nActiveState=" + tc.state + "\nStateChangeTimestampMonotonic=719390059617\n" + tc.job
		if err := os.WriteFile(filepath.Join(dir, "unit"), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		got, err := systemdUnit(t.Context(), "arm64-1")
		if (err != nil) != tc.invalid || got.active != tc.active {
			t.Fatalf("parsed %q as %+v, err %v", data, got, err)
		}
	}
}

func TestPublishingDoesNotRefreshOldOffers(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	var pools []*scaler
	for _, p := range (config{}).pools() {
		pools = append(pools, newFakeScaleSet(p).scaler(p, t.TempDir()))
	}
	arm, x64 := pools[0], pools[1]
	arm.updateReady(4, 3, now.Add(-heartbeat))
	x64.updateReady(2, 0, now)
	check := func(at time.Time, stop bool, stamp time.Time, a, x int) {
		t.Helper()
		got := snapshotAt(pools, at, stop, func(r readiness) int { return r.free })
		want := capacitySnapshot{stamp.UnixMilli(), map[string]int{arm.pool.label: a, x64.pool.label: x}}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("got %+v, want %+v", got, want)
		}
	}
	check(now, false, now.Add(-heartbeat), 4, 2)
	queue := snapshotAt(pools, now, false, func(r readiness) int { return r.places })
	if want := (capacitySnapshot{now.Add(-heartbeat).UnixMilli(), map[string]int{arm.pool.label: 3, x64.pool.label: 0}}); !reflect.DeepEqual(queue, want) {
		t.Fatalf("queue %+v, want %+v", queue, want)
	}
	check(now, true, now, 0, 0)
	check(now.Add(heartbeat), false, now, 0, 2)
	check(now.Add(2*heartbeat), false, now.Add(2*heartbeat), 0, 0)
	check(now.Add(-time.Second), false, now.Add(-heartbeat), 4, 0)
}

func TestFailedPublishRetriesOnceBeforeTheNextHeartbeat(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 2*heartbeat+time.Second)
		defer cancel()
		started := time.Now()
		var at []time.Duration
		publishLoop(ctx, nil, func(force, stopping bool) error {
			at = append(at, time.Since(started))
			if time.Since(started) <= heartbeat {
				return errors.New("HTTP 502")
			}
			return nil
		})
		want := []time.Duration{0, publishRetryAfter, heartbeat, heartbeat + publishRetryAfter, 2 * heartbeat, 2*heartbeat + time.Second}
		if !reflect.DeepEqual(at, want) {
			t.Fatalf("published at %v, want %v", at, want)
		}
	})
}

func TestPlacesAndReplacementsCountOnlyLiveGuests(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	for _, tc := range []struct {
		name                                         string
		admitted, booting, held                      int
		free, assigned, unstarted, start, left, want int
	}{
		{"every slot runs a job", 4, 0, 0, 0, 4, 0, 0, 0, 4},
		{"free slots and running jobs", 2, 0, 0, 2, 2, 0, 0, 2, 4},
		{"other work fills the fleet", 0, 0, 0, 0, 0, 0, 0, 0, 0},
		{"a unit without an admitted guest", 0, 2, 0, 2, 2, 2, 0, 0, 0},
		{"an uncertain slot promises nothing", 0, 0, 2, 0, 2, 0, 0, 0, 0},
		{"a new job gets a guest", 1, 0, 0, 3, 2, 1, 1, 2, 4},
		{"dead jobs GitHub still counts get none", 0, 0, 0, 4, 3, 0, 0, 4, 4},
		{"a new job beside a dead one gets one", 0, 0, 0, 4, 2, 1, 1, 3, 4},
	} {
		slots := make([]slotState, 4)
		for i := range slots {
			slots[i].name = string(rune('a' + i))
			slots[i].occupied = i < tc.admitted+tc.booting+tc.held
			slots[i].stillInOffer = slots[i].occupied && i >= tc.admitted
			if slots[i].occupied && i >= tc.admitted+tc.booting {
				slots[i].heldDispatch = &observation{}
			}
		}
		got := planSlots(slots, tc.free, tc.assigned, tc.unstarted, now)
		if len(got.start) != tc.start || got.free != tc.left || got.places != tc.want {
			t.Errorf("%s: started %d, %d free, %d places, want %d, %d and %d", tc.name, len(got.start), got.free, got.places, tc.start, tc.left, tc.want)
		}
	}
}

func TestAJobRunningOnADeadRunnerGetsNoReplacement(t *testing.T) {
	p := testPool()
	f := newFakeScaleSet(p)
	f.capacity = 2
	// GitHub still counts both jobs, but their guests are gone.
	f.set.Statistics.TotalAssignedJobs, f.set.Statistics.TotalRunningJobs = 2, 2
	s := f.scaler(p, t.TempDir())
	scaleOK(t, s, nil)
	if len(f.starts) != 0 {
		t.Fatalf("started %v for jobs that already run", f.starts)
	}
	f.set.Statistics.TotalAssignedJobs = 3
	scaleOK(t, s, nil)
	if !reflect.DeepEqual(f.starts, []string{"arm64-1"}) {
		t.Fatalf("started %v for one new job", f.starts)
	}
}

func TestUnknownFabricCapacityOffersNoPlaces(t *testing.T) {
	p := testPool()
	f := newFakeScaleSet(p)
	dir := t.TempDir()
	m := marker{Name: p.label + "-aaaaaaaaaaaaaaaaaaaaaaaa", Phase: "dispatch", FabricID: fabricTestID, SetID: p.setID, RunnerID: 7, At: f.now}
	if err := writePrivate(filepath.Join(dir, "arm64-1.json"), m); err != nil {
		t.Fatal(err)
	}
	f.units["arm64-1"] = unit{active: true}
	f.inspect = fabricJob{ID: fabricTestID, State: "running", Providers: []string{"provider"}}
	f.set.Statistics.TotalAssignedJobs, f.set.Statistics.TotalRunningJobs, f.capacity = 1, 1, 2
	s := f.scaler(p, dir)
	scaleOK(t, s, nil)
	if got := s.readReady(); got.free != 2 || got.places != 3 {
		t.Fatalf("known capacity offered %+v", got)
	}
	f.capacityErr = errors.New("Fabric unreachable")
	scaleOK(t, s, nil)
	if got := s.readReady(); got.free != 0 || got.places != 0 {
		t.Fatalf("unknown capacity offered %+v", got)
	}
}

func TestStoppingRepeatsAFailedWithdrawal(t *testing.T) {
	for _, tc := range []struct{ failures, want int }{{0, 1}, {1, 2}, {9, 3}} {
		synctest.Test(t, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			cancel()
			withdrawals := -1 // The first publication at startup also carries stopping.
			publishLoop(ctx, nil, func(force, stopping bool) error {
				if !stopping {
					t.Fatal("published live capacity while stopping")
				}
				withdrawals++
				if withdrawals > 0 && withdrawals <= tc.failures {
					return errors.New("HTTP 502")
				}
				return nil
			})
			if withdrawals != tc.want {
				t.Fatalf("%d failures: withdrew %d times, want %d", tc.failures, withdrawals, tc.want)
			}
		})
	}
}
