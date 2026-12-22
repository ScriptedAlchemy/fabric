package main

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"sync"
	"time"
)

type dialFunc func(context.Context, string, string) (net.Conn, error)

// Consult the current addresses at dial time. A Mac can join or leave a LAN
// or VPN while the VM runs. Routing and source selection belong to the OS.
func allowedDestination(dst netip.AddrPort) bool {
	if dst.Port() == 0 || !dst.Addr().Is4() || !dst.Addr().IsGlobalUnicast() {
		return false
	}
	ip := dst.Addr().As4()
	if ip[0] == 0 || ip[0] >= 240 {
		return false
	}
	addrs, err := net.InterfaceAddrs()
	return err == nil && offHost(ip[:], addrs)
}

func offHost(ip net.IP, addrs []net.Addr) bool {
	for _, addr := range addrs {
		local, ok := addr.(*net.IPNet)
		if !ok || local.IP.Equal(ip) {
			return false
		}
		// Exclude the subnet itself and its directed broadcast. Both
		// endpoints on a point-to-point link are ordinary hosts.
		ones, bits := local.Mask.Size()
		if bits == 32 && ones < 31 && local.Contains(ip) {
			hostMask := ^binary.BigEndian.Uint32(local.Mask)
			host := binary.BigEndian.Uint32(ip) & hostMask
			if host == 0 || host == hostMask {
				return false
			}
		}
	}
	return true
}

func dialHost(ctx context.Context, network string, destination netip.AddrPort, dial dialFunc, admit admitFunc) (net.Conn, error) {
	if !allowedDestination(destination) {
		return nil, errors.New("guest destination is not an off-host IPv4 address")
	}
	if admit != nil && !localPeer(destination.Addr()) {
		settled, err := admit(ctx)
		if err != nil {
			return nil, err
		}
		defer settled()
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return dial(ctx, network, destination.String())
}

func relayTCP(ctx context.Context, guest, host net.Conn, abort func()) {
	relay(ctx, guest, host, 0, abort)
}

const udpIdle = 60 * time.Second

func relayUDP(ctx context.Context, guest net.Conn, destination netip.AddrPort, dial dialFunc, admit admitFunc) {
	host, err := dialHost(ctx, "udp", destination, dial, admit)
	if err != nil {
		guest.Close()
		return
	}
	relay(ctx, guest, host, udpIdle, nil)
}

// Both directions share one lifetime. A TCP FIN leaves the reverse stream
// open for replies. A UDP flow expires after silence in both directions.
func relay(ctx context.Context, guest, host net.Conn, idle time.Duration, abort func()) {
	var once sync.Once
	closeBoth := func() {
		host.Close()
		guest.Close()
	}
	defer once.Do(closeBoth)
	shutdown := func() {
		once.Do(func() {
			if abort != nil {
				// An ordinary close would turn a truncated stream into a FIN.
				abort()
				if tcp, ok := host.(*net.TCPConn); ok {
					tcp.SetLinger(0)
				}
			}
			closeBoth()
		})
	}
	stop := context.AfterFunc(ctx, shutdown)
	defer stop()

	var timer *time.Timer
	if idle != 0 {
		timer = time.AfterFunc(idle, shutdown)
		defer timer.Stop()
	}
	pump := func(dst, src net.Conn) {
		if timer != nil {
			// A single read must hold the entire datagram, even when
			// larger than io.Copy's buffer. A zero-size packet is valid.
			packet := make([]byte, 65535)
			for {
				n, err := src.Read(packet)
				if err != nil {
					break
				}
				timer.Reset(idle)
				if written, err := dst.Write(packet[:n]); err != nil || written != n {
					break
				}
			}
		} else if _, err := io.Copy(dst, src); err == nil {
			if half, ok := dst.(interface{ CloseWrite() error }); ok && half.CloseWrite() == nil {
				return
			}
		}
		shutdown()
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		pump(host, guest)
	}()
	pump(guest, host)
	<-done
}
