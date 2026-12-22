// Each launcher owns one guest. Ethernet frames stay on its private socket
// pair. Only ordinary host sockets and system lookups leave this process.
package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"syscall"
	"time"

	"gvisor.dev/gvisor/pkg/buffer"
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

const (
	nic       = 1
	frameSize = 1500 + header.EthernetMinimumSize
	maxFlows  = 256
	// These TCP buffers cover the local VM hop. Host sockets handle the external path.
	tcpWindow = 64 << 10
	tcpLimit  = 256 << 10
	// Keep the guest-only link out of private LAN and tailnet address space.
	gatewayIP  = "192.0.2.1"
	guestIP    = "192.0.2.2"
	prefixBits = 30
	// Linux ipconfig publishes this DNS address in /proc/net/pnp before init.
	kernelIP = "ip=" + guestIP + "::" + gatewayIP + ":255.255.255.252:::off:" + gatewayIP
)

var (
	gateway = netip.MustParseAddr(gatewayIP)
	guest   = netip.MustParseAddr(guestIP)
)

type network struct {
	dial   dialFunc
	lookup func(context.Context, string) ([]netip.Addr, error)
	// admit waits for Fabric's turn before a connection to the internet.
	admit admitFunc
}

func (n network) start(ctx context.Context, wire net.Conn) error {
	link := channel.New(256, frameSize, "\x02\x00\x00\x00\x00\x02")
	s := stack.New(stack.Options{
		NetworkProtocols:   []stack.NetworkProtocolFactory{ipv4.NewProtocol, arp.NewProtocol},
		TransportProtocols: []stack.TransportProtocolFactory{tcp.NewProtocol, udp.NewProtocol},
	})
	address := tcpip.ProtocolAddress{
		Protocol:          ipv4.ProtocolNumber,
		AddressWithPrefix: netip.PrefixFrom(gateway, prefixBits),
	}
	if err := s.CreateNIC(nic, ethernet.New(link)); err != nil {
		s.Destroy()
		return fmt.Errorf("guest NIC: %s", err)
	}
	// Accept packets for Internet destinations and reply as their original peers.
	for _, err := range []tcpip.Error{
		s.AddProtocolAddress(nic, address, stack.AddressProperties{}),
		s.SetPromiscuousMode(nic, true),
		s.SetSpoofing(nic, true),
		s.SetTransportProtocolOption(tcp.ProtocolNumber, &tcpip.TCPReceiveBufferSizeRangeOption{Min: tcp.MinBufferSize, Default: tcpWindow, Max: tcpLimit}),
		s.SetTransportProtocolOption(tcp.ProtocolNumber, &tcpip.TCPSendBufferSizeRangeOption{Min: tcp.MinBufferSize, Default: tcpWindow, Max: tcpLimit}),
	} {
		if err != nil {
			s.Destroy()
			return fmt.Errorf("guest gateway: %s", err)
		}
	}
	s.SetRouteTable([]tcpip.Route{{Destination: header.IPv4EmptySubnet, NIC: nic}})
	ctx, cancel := context.WithCancel(ctx)
	if err := n.listenDNS(ctx, s); err != nil {
		cancel()
		s.Destroy()
		return fmt.Errorf("guest DNS: %w", err)
	}
	n.forward(ctx, s)
	connectLink(ctx, cancel, wire, s, link)
	return nil
}

func connectLink(ctx context.Context, cancel context.CancelFunc, wire net.Conn, s *stack.Stack, link *channel.Endpoint) {
	context.AfterFunc(ctx, func() {
		wire.Close()
		s.Destroy()
		link.Close()
	})
	go func() {
		defer cancel()
		for {
			frame := make([]byte, frameSize+1)
			size, err := wire.Read(frame)
			if err != nil {
				return
			}
			if size < header.EthernetMinimumSize || size > frameSize {
				continue
			}
			pkt := stack.NewPacketBuffer(stack.PacketBufferOptions{Payload: buffer.MakeWithData(frame[:size])})
			link.InjectInbound(0, pkt)
			pkt.DecRef()
		}
	}()
	go func() {
		defer cancel()
		for {
			pkt := link.ReadContext(ctx)
			if pkt == nil {
				return
			}
			view := pkt.ToView()
			pkt.DecRef()
			_, err := wire.Write(view.AsSlice())
			view.Release()
			// Darwin drops datagrams when the VM's receive queue fills.
			// A lost frame must not disconnect every other flow.
			if errors.Is(err, syscall.ENOBUFS) {
				continue
			}
			if err != nil {
				return
			}
		}
	}()
}

func destination(id stack.TransportEndpointID) (netip.AddrPort, bool) {
	if id.Remote.Addr() != guest || !id.Local.Addr().Is4() {
		return netip.AddrPort{}, false
	}
	dst := id.Local
	if dst.Addr() == gateway {
		return dst, dst.Port() == 53
	}
	return dst, !netip.PrefixFrom(gateway, prefixBits).Contains(dst.Addr())
}

func (n network) forward(ctx context.Context, s *stack.Stack) {
	slots := make(chan struct{}, maxFlows)
	acquire := func() bool {
		select {
		case slots <- struct{}{}:
			return true
		default:
			return false
		}
	}
	release := func() { <-slots }
	streams := tcp.NewForwarder(s, tcpWindow, 64, func(r *tcp.ForwarderRequest) {
		dst, ok := destination(r.ID())
		if !ok {
			r.Complete(true)
			return
		}
		if !acquire() {
			// Some clients retry a reset at once, thousands of times a second.
			// Say nothing and let the guest repeat its SYN.
			r.Complete(false)
			return
		}
		defer release()
		var host net.Conn
		if dst.Addr() != gateway {
			var err error
			host, err = dialHost(ctx, "tcp", dst, n.dial, n.admit)
			if err != nil {
				r.Complete(true)
				return
			}
		}
		var q waiter.Queue
		ep, err := r.CreateEndpoint(&q)
		r.Complete(err != nil)
		if err != nil {
			if host != nil {
				host.Close()
			}
			return
		}
		conn := gonet.NewTCPConn(&q, ep)
		if host == nil {
			n.serveTCPDNS(ctx, conn)
			return
		}
		// A reset must interrupt both pumps even when one is blocked
		// writing to the host and the other is waiting for a reply.
		// gVisor also raises EventErr when an orderly close reaches
		// TIME-WAIT or CLOSED, so only the error state counts.
		flow, cancel := context.WithCancel(ctx)
		defer cancel()
		failed := func() {
			if tcp.EndpointState(ep.State()) == tcp.StateError {
				cancel()
			}
		}
		reset := waiter.NewFunctionEntry(waiter.EventErr, func(waiter.EventMask) { failed() })
		q.EventRegister(&reset)
		defer q.EventUnregister(&reset)
		failed()
		relayTCP(flow, conn, host, ep.Abort)
	})
	s.SetTransportProtocolHandler(tcp.ProtocolNumber, streams.HandlePacket)
	s.SetTransportProtocolHandler(udp.ProtocolNumber, func(id stack.TransportEndpointID, pkt *stack.PacketBuffer) bool {
		dst, ok := destination(id)
		if !ok || dst.Addr() == gateway || !acquire() {
			return false
		}
		// Register synchronously so the next datagram joins this same flow.
		var q waiter.Queue
		ep, err := udp.NewForwarderRequest(s, id, pkt).CreateEndpoint(&q)
		if err != nil {
			release()
			return false
		}
		go func() {
			defer release()
			relayUDP(ctx, gonet.NewUDPConn(&q, ep), dst, n.dial, n.admit)
		}()
		return true
	})
}

func (n network) serveTCPDNS(ctx context.Context, conn net.Conn) {
	defer conn.Close()
	var prefix [2]byte
	for {
		conn.SetDeadline(time.Now().Add(10 * time.Second))
		if _, err := io.ReadFull(conn, prefix[:]); err != nil {
			return
		}
		buf := make([]byte, binary.BigEndian.Uint16(prefix[:]))
		if _, err := io.ReadFull(conn, buf); err != nil {
			return
		}
		query, cancel := context.WithTimeout(ctx, 5*time.Second)
		reply := dnsReply(query, buf, true, n.lookup)
		cancel()
		if reply == nil {
			return
		}
		binary.BigEndian.PutUint16(prefix[:], uint16(len(reply)))
		if _, err := conn.Write(append(prefix[:], reply...)); err != nil {
			return
		}
	}
}
