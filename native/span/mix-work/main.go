// A static workload fixture for the BusyBox span benchmark.
package main

import (
	"crypto/sha256"
	"fmt"
	"os"
	"runtime"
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

func probe(count int) {
	const period = 50 * time.Millisecond
	late := make([]time.Duration, count)
	start := time.Now()
	for i := range late {
		deadline := start.Add(time.Duration(i+1) * period)
		time.Sleep(time.Until(deadline))
		late[i] = time.Since(deadline)
	}
	for i, delay := range late {
		fmt.Printf("%d %d\n", (time.Duration(i+1) * period).Milliseconds(), max(0, delay.Nanoseconds()))
	}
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
	case len(os.Args) == 3 && os.Args[1] == "probe":
		probe(positive(os.Args[2]))
	default:
		fmt.Fprintln(os.Stderr, "mix-work threads WORKERS MIB | probe COUNT")
		os.Exit(2)
	}
}
