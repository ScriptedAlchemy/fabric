package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"syscall"
	"testing"

	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/adapters/gonet"
	"gvisor.dev/gvisor/pkg/tcpip/network/ipv4"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
	"gvisor.dev/gvisor/pkg/tcpip/transport/tcp"
	"gvisor.dev/gvisor/pkg/waiter"
)

// Drive the relay through the gVisor gateway with a loopback host socket, so
// endpoint state changes and kernel FIN/RST handling both take part.
type streamFlow struct {
	guest  *gonet.TCPConn
	ep     tcpip.Endpoint
	server *net.TCPConn
}

func openStream(t *testing.T) streamFlow {
	t.Helper()
	listener, err := net.ListenTCP("tcp", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	s, _ := testGuest(t, network{dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", listener.Addr().String())
	}})
	ep, q := connectGuest(t, s)
	server, err := listener.AcceptTCP()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { server.Close() })
	guest := gonet.NewTCPConn(q, ep)
	t.Cleanup(func() { guest.Close() })
	return streamFlow{guest, ep, server}
}

func connectGuest(t *testing.T, s *stack.Stack) (tcpip.Endpoint, *waiter.Queue) {
	t.Helper()
	var q waiter.Queue
	ep, err := s.NewEndpoint(tcp.ProtocolNumber, ipv4.ProtocolNumber, &q)
	if err != nil {
		t.Fatal(err)
	}
	ready, connected := waiter.NewChannelEntry(waiter.WritableEvents)
	q.EventRegister(&ready)
	defer q.EventUnregister(&ready)
	remote := tcpip.FullAddress{NIC: nic, Addr: tcpip.AddrFrom4(remotePeer.Addr().As4()), Port: remotePeer.Port()}
	if err := ep.Connect(remote); err != nil {
		if _, ok := err.(*tcpip.ErrConnectStarted); !ok {
			t.Fatal(err)
		}
		<-connected
	}
	if err := ep.LastError(); err != nil {
		t.Fatal(err)
	}
	return ep, &q
}

// Larger than every buffer and window on both hops.
var reply = bytes.Repeat([]byte("0123456789abcdef"), 1<<16)

func readAll(t *testing.T, c net.Conn, want []byte) {
	t.Helper()
	got, err := io.ReadAll(c)
	if err != nil {
		t.Fatalf("read %d of %d bytes: %v", len(got), len(want), err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("read %d bytes, want %d", len(got), len(want))
	}
}

func TestGuestFINIsHostEOF(t *testing.T) {
	for _, finish := range []struct {
		name string
		end  func(*gonet.TCPConn) error
	}{{"close", (*gonet.TCPConn).Close}, {"shutdown", (*gonet.TCPConn).CloseWrite}} {
		t.Run(finish.name, func(t *testing.T) {
			f := openStream(t)
			if _, err := f.guest.Write([]byte("request")); err != nil {
				t.Fatal(err)
			}
			if err := finish.end(f.guest); err != nil {
				t.Fatal(err)
			}
			readAll(t, f.server, []byte("request"))
		})
	}
}

func TestHostReplyAfterGuestFIN(t *testing.T) {
	f := openStream(t)
	if _, err := f.guest.Write([]byte("request")); err != nil {
		t.Fatal(err)
	}
	if err := f.guest.CloseWrite(); err != nil {
		t.Fatal(err)
	}
	readAll(t, f.server, []byte("request"))
	sent := make(chan error, 1)
	go func() {
		_, err := f.server.Write(reply)
		sent <- errors.Join(err, f.server.CloseWrite())
	}()
	readAll(t, f.guest, reply)
	if err := <-sent; err != nil {
		t.Fatal(err)
	}
}

func TestGuestReplyAfterHostFIN(t *testing.T) {
	f := openStream(t)
	if _, err := f.server.Write([]byte("request")); err != nil {
		t.Fatal(err)
	}
	if err := f.server.CloseWrite(); err != nil {
		t.Fatal(err)
	}
	readAll(t, f.guest, []byte("request"))
	sent := make(chan error, 1)
	go func() {
		_, err := f.guest.Write(reply)
		sent <- errors.Join(err, f.guest.CloseWrite())
	}()
	readAll(t, f.server, reply)
	if err := <-sent; err != nil {
		t.Fatal(err)
	}
}

func TestGuestResetReachesHost(t *testing.T) {
	f := openStream(t)
	if _, err := f.guest.Write([]byte("partial")); err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadFull(f.server, make([]byte, len("partial"))); err != nil {
		t.Fatal(err)
	}
	f.ep.Abort()
	if _, err := io.ReadAll(f.server); !errors.Is(err, syscall.ECONNRESET) {
		t.Fatalf("host read ended with %v, want a reset", err)
	}
}

func TestHostResetReachesGuest(t *testing.T) {
	f := openStream(t)
	if _, err := f.server.Write([]byte("partial")); err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadFull(f.guest, make([]byte, len("partial"))); err != nil {
		t.Fatal(err)
	}
	f.server.SetLinger(0)
	f.server.Close()
	if _, err := io.ReadAll(f.guest); err == nil || !bytes.Contains([]byte(err.Error()), []byte("reset")) {
		t.Fatalf("guest read ended with %v, want a reset", err)
	}
}
