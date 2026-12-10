package main

import "sync"

// allowance is how many bytes of one stream a sender may still send before its receiver grants more.
type allowance struct {
	mu     sync.Mutex
	cond   sync.Cond
	n      int64
	closed bool
}

func newAllowance() *allowance {
	a := &allowance{n: initialCredit}
	a.cond.L = &a.mu
	return a
}

// wait blocks until some bytes may be sent and returns how many, at most max, or 0 once the allowance is closed.
func (a *allowance) wait(max int) int {
	a.mu.Lock()
	defer a.mu.Unlock()
	for a.n <= 0 && !a.closed {
		a.cond.Wait()
	}
	if a.closed {
		return 0
	}
	return int(min(a.n, int64(max)))
}

// spend records bytes sent.
func (a *allowance) spend(n int) {
	a.mu.Lock()
	a.n -= int64(n)
	a.mu.Unlock()
}

func (a *allowance) grant(n int64) {
	a.mu.Lock()
	a.n += n
	a.cond.Broadcast()
	a.mu.Unlock()
}

// close ends every wait: the stream is over.
func (a *allowance) close() {
	a.mu.Lock()
	a.closed = true
	a.cond.Broadcast()
	a.mu.Unlock()
}
