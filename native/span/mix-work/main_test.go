package main

import (
	"errors"
	"strconv"
	"testing"
	"time"
)

func TestProbeContinuesUntilWorkloadStops(t *testing.T) {
	for _, minimum := range []int{100, 200} {
		t.Run(strconv.Itoa(minimum), func(t *testing.T) {
			i := 0
			// Keep the simulated workload live past the old fixed count and beyond the
			// reservoir size. A real deadline is never needed to release this fixture.
			release := minimum + 1200
			samples, count, err := observe(minimum, func(deadline int) time.Duration {
				i++
				if i != deadline {
					t.Fatalf("deadline %d, want %d", deadline, i)
				}
				return time.Duration(i)
			}, func() (bool, error) { return i == release, nil })
			if err != nil || count != release || len(samples) != retainedSamples {
				t.Fatalf("count=%d retained=%d err=%v", count, len(samples), err)
			}
			seen := map[int]bool{}
			var late bool
			for _, sample := range samples {
				if seen[sample.index] || sample.delay != time.Duration(sample.index) {
					t.Fatalf("invalid retained sample: %#v", sample)
				}
				seen[sample.index] = true
				late = late || sample.index > minimum
			}
			if !late {
				t.Fatal("no samples retained from the extended window")
			}
		})
	}
}

func TestProbeStopsOnMarkerError(t *testing.T) {
	failure := errors.New("export unavailable")
	_, count, err := observe(100, func(int) time.Duration { return 0 }, func() (bool, error) { return false, failure })
	if count != 100 || err != failure {
		t.Fatalf("count=%d err=%v", count, err)
	}
}
