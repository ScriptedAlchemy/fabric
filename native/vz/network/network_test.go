package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"sync/atomic"
	"syscall"
	"testing"

	"golang.org/x/net/dns/dnsmessage"
	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/adapters/gonet"
	"gvisor.dev/gvisor/pkg/tcpip/header"
	"gvisor.dev/gvisor/pkg/tcpip/link/channel"
	"gvisor.dev/gvisor/pkg/tcpip/link/ethernet"
	"gvisor.dev/gvisor/pkg/tcpip/network/arp"
	"gvisor.dev/gvisor/pkg/tcpip/network/ipv4"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
	"gvisor.dev/gvisor/pkg/tcpip/transport/tcp"
	"gvisor.dev/gvisor/pkg/tcpip/transport/udp"
	"gvisor.dev/gvisor/pkg/waiter"
)

// Model the guest's Ethernet device entirely in memory. No host routes,
// network connections, system lookups or virtualization privileges required.
type testWire struct {
	net.Conn
	full atomic.Bool
}

func (w *testWire) Write(b []byte) (int, error) {
	if w.full.Swap(false) {
		return 0, syscall.ENOBUFS
	}
	return w.Conn.Write(b)
}

func testGuest(t *testing.T, n network) (*stack.Stack, *testWire) {
	t.Helper()
	ctx := t.Context()
	a, b := net.Pipe()
	wire := &testWire{Conn: a}
	if err := n.start(ctx, wire); err != nil {
		t.Fatal(err)
	}
	client := stack.New(stack.Options{
		NetworkProtocols:   []stack.NetworkProtocolFactory{ipv4.NewProtocol, arp.NewProtocol},
		TransportProtocols: []stack.TransportProtocolFactory{tcp.NewProtocol, udp.NewProtocol},
	})
	link := channel.New(64, frameSize, "\x02\x00\x00\x00\x00\x0f")

	if err := client.CreateNIC(nic, ethernet.New(link)); err != nil {
		t.Fatal(err)
	}
	addr := tcpip.ProtocolAddress{
		Protocol:          ipv4.ProtocolNumber,
		AddressWithPrefix: tcpip.AddressWithPrefix{Address: tcpip.AddrFrom4(guest.As4()), PrefixLen: prefixBits},
	}
	if err := client.AddProtocolAddress(nic, addr, stack.AddressProperties{}); err != nil {
		t.Fatal(err)
	}
	client.SetRouteTable([]tcpip.Route{
		{Destination: addr.AddressWithPrefix.Subnet(), NIC: nic},
		{Destination: header.IPv4EmptySubnet, NIC: nic, Gateway: tcpip.AddrFrom4(gateway.As4())},
	})
	linkCtx, cancel := context.WithCancel(ctx)
	connectLink(linkCtx, cancel, b, client, link)
	return client, wire
}

func TestGuestDNS(t *testing.T) {
	s, wire := testGuest(t, network{lookup: func(ctx context.Context, name string) ([]netip.Addr, error) {
		if name != "service.example." {
			t.Errorf("unexpected name %q", name)
		}
		return []netip.Addr{remotePeer.Addr()}, nil
	}})
	server := tcpip.FullAddress{NIC: nic, Addr: tcpip.AddrFrom4(gateway.As4()), Port: 53}
	q := dnsQuestion(t, dnsmessage.TypeA)
	// More distinct source ports than the TCP/UDP relay pool. DNS must
	// release capacity as soon as each answer is sent.
	for i := 0; i <= maxFlows; i++ {
		c, err := gonet.DialUDP(s, nil, &server, ipv4.ProtocolNumber)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := c.Write(q); err != nil {
			t.Fatal(err)
		}
		var buf [512]byte
		size, err := c.Read(buf[:])
		c.Close()
		if err != nil {
			t.Fatal(err)
		}
		if len(readDNS(t, buf[:size]).Answers) != 1 {
			t.Fatal("missing UDP answer")
		}
	}
	// glibc can send both address-family queries before reading either reply.
	paired, err := gonet.DialUDP(s, nil, &server, ipv4.ProtocolNumber)
	if err != nil {
		t.Fatal(err)
	}
	defer paired.Close()
	for _, question := range [][]byte{q, dnsQuestion(t, dnsmessage.TypeAAAA)} {
		if _, err := paired.Write(question); err != nil {
			t.Fatal(err)
		}
	}
	seen := map[dnsmessage.Type]bool{}
	for range 2 {
		var buf [512]byte
		size, err := paired.Read(buf[:])
		if err != nil {
			t.Fatal(err)
		}
		seen[readDNS(t, buf[:size]).Questions[0].Type] = true
	}
	if !seen[dnsmessage.TypeA] || !seen[dnsmessage.TypeAAAA] {
		t.Fatalf("paired replies %v", seen)
	}
	c, err := gonet.DialContextTCP(t.Context(), s, server, ipv4.ProtocolNumber)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	wire.full.Store(true) // one dropped frame cannot take down the NIC
	for range 2 {
		if _, err = c.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(q))), q...)); err != nil {
			t.Fatal(err)
		}
		var size uint16
		if err = binary.Read(c, binary.BigEndian, &size); err != nil {
			t.Fatal(err)
		}
		buf := make([]byte, size)
		if _, err = io.ReadFull(c, buf); err != nil {
			t.Fatal(err)
		}
		if len(readDNS(t, buf).Answers) != 1 {
			t.Fatal("missing TCP answer")
		}
	}
}

func TestGuestSockets(t *testing.T) {
	var calls atomic.Int32
	s, _ := testGuest(t, network{dial: func(ctx context.Context, proto, address string) (net.Conn, error) {
		calls.Add(1)
		if address != "203.0.113.9:443" {
			return nil, errors.New("unreachable")
		}
		a, b := net.Pipe()
		go func() { defer b.Close(); io.Copy(b, b) }()
		return a, nil
	}})
	remote := tcpip.FullAddress{NIC: nic, Addr: tcpip.AddrFrom4(remotePeer.Addr().As4()), Port: 443}
	tcpConn, err := gonet.DialContextTCP(t.Context(), s, remote, ipv4.ProtocolNumber)
	if err != nil {
		t.Fatal(err)
	}
	udpConn, err := gonet.DialUDP(s, nil, &remote, ipv4.ProtocolNumber)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []net.Conn{tcpConn, udpConn} {
		data := bytes.Repeat([]byte("payload"), 512)
		if _, err = c.Write(data); err != nil {
			t.Fatal(err)
		}
		response := make([]byte, len(data))
		if _, err = io.ReadFull(c, response); err != nil || !bytes.Equal(data, response) {
			t.Fatalf("relay %T: %v", c, err)
		}
		c.Close()
	}
	remote.Port = 80
	if c, err := gonet.DialContextTCP(t.Context(), s, remote, ipv4.ProtocolNumber); err == nil {
		c.Close()
		t.Fatal("acknowledged refused host dial")
	}
	remote.Addr = tcpip.AddrFrom4(gateway.As4())
	if c, err := gonet.DialContextTCP(t.Context(), s, remote, ipv4.ProtocolNumber); err == nil {
		c.Close()
		t.Fatal("accepted gateway connection")
	}
	if calls.Load() != 3 {
		t.Fatalf("host dials %d", calls.Load())
	}
}

func TestHostResetIsNotGuestEOF(t *testing.T) {
	host, server := streamPair()
	defer server.Close()
	s, _ := testGuest(t, network{dial: func(context.Context, string, string) (net.Conn, error) {
		return host, nil
	}})
	remote := tcpip.FullAddress{NIC: nic, Addr: tcpip.AddrFrom4(remotePeer.Addr().As4()), Port: 443}
	client, err := gonet.DialContextTCP(t.Context(), s, remote, ipv4.ProtocolNumber)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	if _, err := io.WriteString(server, "partial"); err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadFull(client, make([]byte, len("partial"))); err != nil {
		t.Fatal(err)
	}
	server.w.CloseWithError(syscall.ECONNRESET)
	if _, err := io.ReadAll(client); err == nil {
		t.Fatal("guest accepted truncated stream as complete")
	}
}

type blockedHost struct {
	net.Conn
	writing chan struct{}
	closed  chan struct{}
}

func (h blockedHost) Close() error {
	defer close(h.closed)
	return h.Conn.Close()
}

func (h blockedHost) Write(data []byte) (int, error) {
	close(h.writing)
	return h.Conn.Write(data)
}

func TestGuestResetInterruptsBlockedHostWrite(t *testing.T) {
	host, server := net.Pipe()
	defer server.Close()
	writing := make(chan struct{})
	closed := make(chan struct{})
	s, _ := testGuest(t, network{dial: func(context.Context, string, string) (net.Conn, error) {
		return blockedHost{host, writing, closed}, nil
	}})
	var q waiter.Queue
	ep, err := s.NewEndpoint(tcp.ProtocolNumber, ipv4.ProtocolNumber, &q)
	if err != nil {
		t.Fatal(err)
	}
	defer ep.Close()
	ready, connected := waiter.NewChannelEntry(waiter.WritableEvents)
	q.EventRegister(&ready)
	defer q.EventUnregister(&ready)
	remote := tcpip.FullAddress{NIC: nic, Addr: tcpip.AddrFrom4(remotePeer.Addr().As4()), Port: 443}
	if err := ep.Connect(remote); err != nil {
		if _, ok := err.(*tcpip.ErrConnectStarted); !ok {
			t.Fatal(err)
		}
		<-connected
	}
	if _, err := gonet.NewTCPConn(&q, ep).Write([]byte("blocked")); err != nil {
		t.Fatal(err)
	}
	<-writing
	ep.Abort()
	<-closed
}
