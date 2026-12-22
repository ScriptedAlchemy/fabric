package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"testing"
	"testing/synctest"
	"time"
)

var remotePeer = netip.MustParseAddrPort("203.0.113.9:443")

func TestDestinationFilter(t *testing.T) {
	for _, dst := range []string{
		"127.1.2.3:80", "0.0.0.0:80", "0.0.0.1:80", "169.254.169.254:80",
		"224.0.0.251:5353", "255.255.255.255:9", "[::1]:80", "[::ffff:127.0.0.1]:80", "203.0.113.9:0",
	} {
		if allowedDestination(netip.MustParseAddrPort(dst)) {
			t.Errorf("allowed %s", dst)
		}
	}
	locals := []net.Addr{
		&net.IPNet{IP: net.IPv4(10, 1, 2, 3), Mask: net.CIDRMask(23, 32)},
		&net.IPNet{IP: net.IPv4(100, 64, 1, 2), Mask: net.CIDRMask(32, 32)},
		&net.IPNet{IP: net.IPv4(192, 0, 2, 0), Mask: net.CIDRMask(31, 32)},
	}
	for addr, want := range map[string]bool{
		"10.1.2.3": false, "10.1.2.0": false, "10.1.3.255": false, "10.1.2.255": true,
		"100.64.1.2": false, "100.64.1.3": true, "192.0.2.1": true,
	} {
		if offHost(net.ParseIP(addr).To4(), locals) != want {
			t.Errorf("offHost(%s) should be %t", addr, want)
		}
	}
}

func TestDialRefusalAndDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		calls := 0
		dial := func(ctx context.Context, network, address string) (net.Conn, error) {
			calls++
			if network != "tcp" || address != remotePeer.String() {
				t.Fatalf("unexpected dial %s %s", network, address)
			}
			<-ctx.Done()
			return nil, ctx.Err()
		}
		if _, err := dialHost(t.Context(), "tcp", netip.MustParseAddrPort("127.0.0.1:80"), dial, nil); err == nil || calls != 0 {
			t.Fatal("loopback must be refused before dialing")
		}
		if _, err := dialHost(t.Context(), "tcp", remotePeer, dial, nil); !errors.Is(err, context.DeadlineExceeded) || calls != 1 {
			t.Fatalf("dial error %v, calls %d", err, calls)
		}
	})
}

// Two independent pipes support a FIN without closing the return path.
type streamEnd struct {
	net.Conn
	r *io.PipeReader
	w *io.PipeWriter
}

func streamPair() (streamEnd, streamEnd) {
	r1, w1 := io.Pipe()
	r2, w2 := io.Pipe()
	return streamEnd{r: r1, w: w2}, streamEnd{r: r2, w: w1}
}

func (s streamEnd) Read(b []byte) (int, error)  { return s.r.Read(b) }
func (s streamEnd) Write(b []byte) (int, error) { return s.w.Write(b) }
func (s streamEnd) CloseWrite() error           { return s.w.Close() }
func (s streamEnd) Close() error                { return errors.Join(s.r.Close(), s.w.Close()) }

func TestTCPReplyAfterFIN(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		client, guest := streamPair()
		host, server := streamPair()
		go relayTCP(t.Context(), guest, host, nil)
		exchange := func(src, dst streamEnd, message string) {
			t.Helper()
			if _, err := io.WriteString(src, message); err != nil {
				t.Fatal(err)
			}
			src.CloseWrite()
			if b, err := io.ReadAll(dst); err != nil || string(b) != message {
				t.Fatalf("received %q, %v", b, err)
			}
		}
		exchange(client, server, "request")
		exchange(server, client, "response")
	})
}

func TestTCPShutdownDuringBlockedWrite(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		client, guest := net.Pipe()
		host, server := net.Pipe()
		done := make(chan struct{})
		go func() {
			defer close(done)
			relayTCP(ctx, guest, host, nil)
		}()
		if _, err := io.WriteString(client, "no reader"); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		cancel()
		<-done
		for _, peer := range []net.Conn{client, server} {
			if _, err := peer.Read(make([]byte, 1)); err != io.EOF {
				t.Fatalf("peer remained open: %v", err)
			}
		}
	})
}

func TestUDPBoundariesAndIdleExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		client, guest := net.Pipe()
		host, server := net.Pipe()
		done := make(chan struct{})
		go func() {
			defer close(done)
			relayUDP(t.Context(), guest, remotePeer, func(_ context.Context, network, address string) (net.Conn, error) {
				if network != "udp" || address != remotePeer.String() {
					t.Errorf("unexpected dial %s %s", network, address)
				}
				return host, nil
			}, nil)
		}()
		exchange := func(src, dst net.Conn, packet []byte) {
			t.Helper()
			time.Sleep(udpIdle * 3 / 4) // Virtual time, traffic in either direction keeps the flow alive.
			if _, err := src.Write(packet); err != nil {
				t.Fatal(err)
			}
			buf := make([]byte, 65535)
			if n, err := dst.Read(buf); err != nil || !bytes.Equal(packet, buf[:n]) {
				t.Fatalf("received %d of %d bytes, %v", n, len(packet), err)
			}
		}
		exchange(client, server, nil)
		exchange(server, client, bytes.Repeat([]byte{0x42}, 65507))
		exchange(client, server, []byte("packet"))
		<-done
	})
}
