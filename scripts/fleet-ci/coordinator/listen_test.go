package main

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"testing/synctest"
	"time"

	"github.com/actions/scaleset"
)

func testPool() pool {
	p := livePools()[0]
	p.setID = 17
	return p
}

func testSet(p pool) *scaleset.RunnerScaleSet {
	return &scaleset.RunnerScaleSet{ID: p.setID, Name: p.label, RunnerGroupID: runnerGroup,
		Labels: []scaleset.Label{{Name: p.label, Type: "system"}}, RunnerSetting: scaleset.RunnerSetting{DisableUpdate: true},
		Statistics: &scaleset.RunnerScaleSetStatistic{}}
}

func jobAvailable(ids ...int64) *scaleset.RunnerScaleSetMessage {
	msg := &scaleset.RunnerScaleSetMessage{Statistics: &scaleset.RunnerScaleSetStatistic{}}
	for _, id := range ids {
		msg.JobAvailableMessages = append(msg.JobAvailableMessages, &scaleset.JobAvailable{JobMessageBase: scaleset.JobMessageBase{RunnerRequestID: id}})
	}
	return msg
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

func TestStoppingRepeatsAFailedWithdrawal(t *testing.T) {
	for _, tc := range []struct{ failures, want int }{{0, 1}, {1, 2}, {9, 3}} {
		synctest.Test(t, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			cancel()
			withdrawals := -1 // The first publication at startup also carries stopping.
			publishLoop(ctx, nil, func(force, stopping bool) error {
				if !stopping {
					t.Fatal("published an ordinary signal while stopping")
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
