package main

import (
	"bytes"
	"context"
	"net"
	"time"

	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/adapters/gonet"
	"gvisor.dev/gvisor/pkg/tcpip/network/ipv4"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
)

func (n network) listenDNS(ctx context.Context, s *stack.Stack) error {
	addr := tcpip.FullAddress{NIC: nic, Addr: tcpip.AddrFrom4(gateway.As4()), Port: 53}
	conn, err := gonet.DialUDP(s, &addr, nil, ipv4.ProtocolNumber)
	if err != nil {
		return err
	}
	go func() {
		stop := context.AfterFunc(ctx, func() { conn.Close() })
		defer stop()
		defer conn.Close()

		slots := make(chan struct{}, 32)
		buf := make([]byte, 65535)
		for {
			size, from, err := conn.ReadFrom(buf)
			if err != nil || ctx.Err() != nil {
				return
			}
			peer := from.(*net.UDPAddr).AddrPort()
			if peer.Addr() != guest || peer.Port() == 0 {
				continue
			}
			// A and AAAA queries can share a source port. Let the stack
			// queue bursts while all lookup slots are occupied.
			select {
			case slots <- struct{}{}:
			case <-ctx.Done():
				return
			}
			packet := bytes.Clone(buf[:size])
			go func() {
				defer func() { <-slots }()
				query, cancel := context.WithTimeout(ctx, 5*time.Second)
				defer cancel()
				if reply := dnsReply(query, packet, false, n.lookup); reply != nil && ctx.Err() == nil {
					conn.WriteTo(reply, from)
				}
			}()
		}
	}()
	return nil
}
