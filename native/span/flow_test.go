package main

import (
	"sync"
	"testing"
)

func TestAllowanceStopsTheSenderUntilTheReceiverGrants(t *testing.T) {
	a := newAllowance()
	if n := a.wait(maxData); n != maxData {
		t.Fatalf("first wait: %d", n)
	}
	a.spend(initialCredit)
	sent := make(chan int)
	go func() { sent <- a.wait(maxData) }()
	select {
	case n := <-sent:
		t.Fatalf("a sender with no allowance sent %d bytes", n)
	default:
	}
	a.grant(100)
	if n := <-sent; n != 100 {
		t.Fatalf("after a grant of 100: %d", n)
	}
	a.spend(100)
	go func() { sent <- a.wait(maxData) }()
	a.close()
	if n := <-sent; n != 0 {
		t.Fatalf("after close: %d", n)
	}
}

// A sender and receiver that share an allowance never have more than the initial credit in flight.
func TestAllowanceBoundsBytesInFlight(t *testing.T) {
	a := newAllowance()
	var mu sync.Mutex
	inFlight, peak := 0, 0
	queue := make(chan int, 1<<16)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for n := range queue {
			mu.Lock()
			inFlight -= n
			mu.Unlock()
			a.grant(int64(n))
		}
	}()
	for sent := 0; sent < 64<<20; {
		n := a.wait(32 << 10)
		a.spend(n)
		mu.Lock()
		inFlight += n
		peak = max(peak, inFlight)
		mu.Unlock()
		queue <- n
		sent += n
	}
	close(queue)
	wg.Wait()
	if peak > initialCredit {
		t.Errorf("%d bytes in flight, more than %d", peak, initialCredit)
	}
}
