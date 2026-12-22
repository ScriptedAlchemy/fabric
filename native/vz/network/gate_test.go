package main

import (
	"context"
	"io"
	"net"
	"net/netip"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

// Every connection reaches a listener on this machine's loopback, whatever
// address the guest asked for.
func TestInternetConnectionsWaitForFabric(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			defer conn.Close()
		}
	}()
	var dials atomic.Int32
	dial := func(ctx context.Context, network, _ string) (net.Conn, error) {
		dials.Add(1)
		return (&net.Dialer{}).DialContext(ctx, network, listener.Addr().String())
	}
	fabric, helper := net.Pipe()
	admit := newGate(helper).admit
	expect := func(want byte) {
		t.Helper()
		var got [1]byte
		if _, err := io.ReadFull(fabric, got[:]); err != nil || got[0] != want {
			t.Fatalf("Fabric received %q, %v; want %q", got, err, want)
		}
	}

	const count = 20
	connected := make(chan error, count)
	for range count {
		go func() {
			conn, err := dialHost(t.Context(), "tcp", remotePeer, dial, admit)
			if err == nil {
				conn.Close()
			}
			connected <- err
		}()
	}
	for range count {
		expect('?')
	}
	if n := dials.Load(); n != 0 {
		t.Fatalf("%d connections started without a turn", n)
	}
	for i := range int32(count) {
		if _, err := fabric.Write([]byte("!")); err != nil {
			t.Fatal(err)
		}
		expect('.')
		if n := dials.Load(); n != i+1 {
			t.Fatalf("%d connections after %d turns", n, i+1)
		}
		if err := <-connected; err != nil {
			t.Fatal(err)
		}
	}

	// A LAN peer needs no turn. Nothing reads the gate here, so asking would block.
	conn, err := dialHost(t.Context(), "tcp", netip.MustParseAddrPort("172.31.255.254:80"), dial, admit)
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()

	go func() {
		_, err := dialHost(t.Context(), "tcp", remotePeer, dial, admit)
		connected <- err
	}()
	expect('?')
	fabric.Close()
	if err := <-connected; err == nil || dials.Load() != count+1 {
		t.Fatalf("a closed gate let a connection start: %v", err)
	}
}

func TestDialDeadlineStartsAfterTheWait(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		turn := make(chan struct{})
		admit := func(context.Context) (func(), error) { <-turn; return func() {}, nil }
		result := make(chan error)
		go func() {
			_, err := dialHost(t.Context(), "tcp", remotePeer, func(ctx context.Context, _, _ string) (net.Conn, error) {
				return nil, ctx.Err()
			}, admit)
			result <- err
		}()
		time.Sleep(time.Minute) // Virtual time.
		turn <- struct{}{}
		if err := <-result; err != nil {
			t.Fatalf("waiting used up the dial's time: %v", err)
		}
	})
}

func TestLocalPeersAreExempt(t *testing.T) {
	for address, want := range map[string]bool{
		"10.0.0.1": true, "172.16.0.1": true, "172.32.0.1": false, "192.168.1.1": true, "169.254.1.1": true,
		"100.64.0.1": true, "100.127.255.254": true, "100.128.0.1": false, "104.16.1.34": false,
	} {
		if localPeer(netip.MustParseAddr(address)) != want {
			t.Errorf("localPeer(%s) should be %t", address, want)
		}
	}
}
