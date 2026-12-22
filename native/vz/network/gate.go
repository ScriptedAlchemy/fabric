package main

import (
	"context"
	"errors"
	"io"
	"net/netip"
	"sync"
)

// admitFunc waits until a connection may start. The caller calls settled once
// the connection is answered or has failed.
type admitFunc func(context.Context) (settled func(), err error)

// gate asks the Fabric process, which shares the host's limit among all its
// guests. It sends "?" for each connection and "." once one is settled. Each
// "!" from Fabric lets one waiting connection start.
type gate struct {
	channel io.ReadWriter
	mu      sync.Mutex
	turns   chan struct{}
	closed  chan struct{}
}

func newGate(channel io.ReadWriter) *gate {
	g := &gate{channel: channel, turns: make(chan struct{}), closed: make(chan struct{})}
	go func() {
		defer close(g.closed)
		var turn [1]byte
		for {
			if _, err := io.ReadFull(channel, turn[:]); err != nil {
				return
			}
			g.turns <- struct{}{}
		}
	}()
	return g
}

func (g *gate) send(message string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	_, err := io.WriteString(g.channel, message)
	return err
}

func (g *gate) admit(ctx context.Context) (func(), error) {
	if err := g.send("?"); err != nil {
		return nil, err
	}
	select {
	case <-g.turns:
		return func() { g.send(".") }, nil
	case <-g.closed:
		return nil, errors.New("Fabric closed the connection gate")
	case <-ctx.Done():
		// The guest is gone, and this helper exits with it.
		return nil, ctx.Err()
	}
}

var tailnet = netip.MustParsePrefix("100.64.0.0/10")

// localPeer reports a LAN or tailnet address. Those do not cross the
// internet gateway that the limit protects.
func localPeer(ip netip.Addr) bool {
	return ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() || tailnet.Contains(ip)
}
