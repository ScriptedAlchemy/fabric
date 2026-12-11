// A static workload fixture for the BusyBox span benchmark.
package main

import (
	"crypto/sha256"
	"fmt"
	"math/rand/v2"
	"os"
	"runtime"
	"slices"
	"strconv"
	"time"
)

func threads(workers, mib int) {
	runtime.GOMAXPROCS(workers)
	digests := make([]chan [sha256.Size]byte, workers)
	start := make(chan struct{})
	for i := range digests {
		digests[i] = make(chan [sha256.Size]byte, 1)
		go func() {
			runtime.LockOSThread()
			defer runtime.UnlockOSThread()
			<-start
			h := sha256.New()
			fmt.Fprintln(h, i)
			block := make([]byte, 1<<20)
			for range mib {
				h.Write(block)
			}
			var digest [sha256.Size]byte
			h.Sum(digest[:0])
			digests[i] <- digest
		}()
	}
	close(start)
	for _, digest := range digests {
		fmt.Printf("%x\n", <-digest)
	}
}

const period = 50 * time.Millisecond
const retainedSamples = 256

type sample struct {
	index int
	delay time.Duration
}

// Observe every deadline, but retain a uniform sample of long runs so that
// persisting and validating the benchmark does not grow without bound.
func observe(minimum int, wait func(int) time.Duration, stopped func() (bool, error)) ([]sample, int, error) {
	var samples []sample
	random := rand.New(rand.NewPCG(0, 1))
	for i := 1; ; i++ {
		current := sample{i, wait(i)}
		if len(samples) < retainedSamples {
			samples = append(samples, current)
		} else if slot := random.IntN(i); slot < len(samples) {
			samples[slot] = current
		}
		if i >= minimum && (i-minimum)%4 == 0 {
			done, err := stopped()
			if done || err != nil {
				return samples, i, err
			}
		}
	}
}

func probe(minimum int, samplePath, stopPath string) error {
	start := time.Now()
	samples, count, err := observe(minimum, func(i int) time.Duration {
		deadline := start.Add(time.Duration(i) * period)
		time.Sleep(time.Until(deadline))
		return time.Since(deadline)
	}, func() (bool, error) {
		if stopPath == "" {
			return true, nil
		}
		_, err := os.Stat(stopPath)
		if os.IsNotExist(err) {
			return false, nil
		}
		return err == nil, err
	})
	if err != nil {
		return err
	}
	out, err := os.Create(samplePath)
	if err != nil {
		return err
	}
	defer out.Close()
	slices.SortFunc(samples, func(a, b sample) int { return a.index - b.index })
	if _, err := fmt.Fprintln(out, "count", count); err != nil {
		return err
	}
	for _, current := range samples {
		if _, err := fmt.Fprintf(out, "%d %d\n", int64(current.index)*period.Milliseconds(), max(0, current.delay.Nanoseconds())); err != nil {
			return err
		}
	}
	for i := 1; i <= minimum; i++ {
		if _, err := fmt.Println(int64(i) * period.Milliseconds()); err != nil {
			return err
		}
	}
	return out.Close()
}

func positive(value string) int {
	n, err := strconv.Atoi(value)
	if err != nil || n <= 0 {
		fmt.Fprintln(os.Stderr, "expected a positive integer")
		os.Exit(2)
	}
	return n
}

func main() {
	switch {
	case len(os.Args) == 4 && os.Args[1] == "threads":
		threads(positive(os.Args[2]), positive(os.Args[3]))
	case len(os.Args) == 5 && os.Args[1] == "probe":
		if err := probe(positive(os.Args[2]), os.Args[3], os.Args[4]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	default:
		fmt.Fprintln(os.Stderr, "mix-work threads WORKERS MIB | probe MINIMUM SAMPLES STOP_PATH")
		os.Exit(2)
	}
}
