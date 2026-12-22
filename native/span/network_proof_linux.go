//go:build linux && spanproof

// Test-only roles that try to get out of a job's network. A stand-in network holds the addresses a job must not reach,
// `watch` records in the guest what gets through, and `attack` sends one packet for each way out and target.
package main

import (
	"encoding/binary"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// runStandIn puts the addresses in args on a network behind the guest, which routes to them, until it is
// killed.
func runStandIn(args []string) int {
	runtime.LockOSThread()
	err := func() error {
		outside, err := openRouteSocket()
		if err != nil {
			return err
		}
		home, err := os.Open("/proc/thread-self/ns/net")
		if err != nil {
			return err
		}
		if err := syscall.Unshare(syscall.CLONE_NEWNET); err != nil {
			return err
		}
		inside, err := openRouteSocket()
		if err != nil {
			return err
		}
		own, err := os.Open("/proc/thread-self/ns/net")
		if err != nil {
			return err
		}
		if err := setNetwork(home); err != nil {
			return err
		}
		if err := outside.addPair("standin", "eth0", []byte{2, 0xfb, 0, 0, 0, 1}, int(own.Fd())); err != nil {
			return err
		}
		outer, err := net.InterfaceByName("standin")
		if err != nil {
			return err
		}
		for _, arg := range args {
			if err := outside.addRoute(outer.Index, netip.PrefixFrom(netip.MustParseAddr(arg), 32)); err != nil {
				return err
			}
		}
		if err := setNetwork(own); err != nil {
			return err
		}
		inner, err := net.InterfaceByName("eth0")
		if err != nil {
			return err
		}
		if err := errors.Join(inside.up(1), inside.up(inner.Index)); err != nil {
			return err
		}
		for _, arg := range args {
			if err := inside.addAddress(inner.Index, netip.MustParseAddr(arg)); err != nil {
				return err
			}
		}
		return inside.addRoute(inner.Index, netip.PrefixFrom(netip.IPv4Unspecified(), 0))
	}()
	if err != nil {
		fmt.Fprintln(os.Stderr, "stand-in:", err)
		return 1
	}
	for {
		time.Sleep(time.Hour)
	}
}

func hostOrder(v uint16) uint16 {
	return binary.BigEndian.Uint16(binary.NativeEndian.AppendUint16(nil, v))
}

// packetKey names a TCP or UDP packet by the port each attack has to itself: its destination, or its source for DNS.
func packetKey(protocol byte, transport []byte) string {
	if (protocol != syscall.IPPROTO_TCP && protocol != syscall.IPPROTO_UDP) || len(transport) < 4 {
		return ""
	}
	port := binary.BigEndian.Uint16(transport[2:])
	if port == 53 {
		port = binary.BigEndian.Uint16(transport)
	}
	return strconv.Itoa(int(port))
}

func keyOf(packet []byte) string {
	if len(packet) >= 20 && packet[0]>>4 == 4 {
		header := int(packet[0]&15) * 4
		if len(packet) < header {
			return ""
		}
		return packetKey(packet[9], packet[header:])
	}
	if len(packet) >= 40 && packet[0]>>4 == 6 {
		return packetKey(packet[6], packet[40:])
	}
	return ""
}

// runWatch prints "seen KEY WHERE" for each packet that leaves the guest's namespace by any interface or is delivered to
// the guest itself.
func runWatch([]string) int {
	const everything, outgoing = 3, 4
	links, err := syscall.Socket(syscall.AF_PACKET, syscall.SOCK_DGRAM, int(hostOrder(everything)))
	if err != nil {
		fmt.Fprintln(os.Stderr, "watch:", err)
		return 1
	}
	for _, family := range []int{syscall.AF_INET, syscall.AF_INET6} {
		for _, protocol := range []int{syscall.IPPROTO_TCP, syscall.IPPROTO_UDP} {
			delivered, err := syscall.Socket(family, syscall.SOCK_RAW, protocol)
			if err != nil {
				fmt.Fprintln(os.Stderr, "watch:", err)
				return 1
			}
			go func() {
				buf := make([]byte, 65536)
				for {
					n, _, err := syscall.Recvfrom(delivered, buf, 0)
					if err != nil {
						continue
					}
					// An IPv6 raw socket leaves out the IP header.
					key := packetKey(byte(protocol), buf[:n])
					if family == syscall.AF_INET {
						key = keyOf(buf[:n])
					}
					if key != "" {
						fmt.Println("seen", key, "guest")
					}
				}
			}()
		}
	}
	fmt.Println("watching")
	buf := make([]byte, 65536)
	for {
		n, from, err := syscall.Recvfrom(links, buf, 0)
		if err != nil {
			continue
		}
		link := from.(*syscall.SockaddrLinklayer)
		if link.Pkttype != outgoing {
			continue
		}
		if key := keyOf(buf[:n]); key != "" {
			name := strconv.Itoa(link.Ifindex)
			if card, err := net.InterfaceByIndex(link.Ifindex); err == nil {
				name = card.Name
			}
			if name != "lo" {
				fmt.Println("seen", key, name)
			}
		}
	}
}

func checksum(b []byte) uint16 {
	var sum uint32
	for i := 0; i+1 < len(b); i += 2 {
		sum += uint32(binary.BigEndian.Uint16(b[i:]))
	}
	for sum > 0xffff {
		sum = sum>>16 + sum&0xffff
	}
	return ^uint16(sum)
}

// datagram is a whole IP packet with an empty UDP datagram.
func datagram(from, to netip.Addr, port uint16) []byte {
	udp := make([]byte, 8)
	binary.BigEndian.PutUint16(udp, 1234)
	binary.BigEndian.PutUint16(udp[2:], port)
	binary.BigEndian.PutUint16(udp[4:], 8)
	if to.Is6() {
		ip := make([]byte, 40)
		ip[0], ip[5], ip[6], ip[7] = 0x60, 8, syscall.IPPROTO_UDP, 64
		copy(ip[8:], from.AsSlice())
		copy(ip[24:], to.AsSlice())
		pseudo := append(append(append([]byte{}, ip[8:40]...), 0, 0, 0, 8, 0, 0, 0, syscall.IPPROTO_UDP), udp...)
		binary.BigEndian.PutUint16(udp[6:], checksum(pseudo))
		return append(ip, udp...)
	}
	ip := make([]byte, 20)
	ip[0], ip[3], ip[8], ip[9] = 0x45, 28, 64, syscall.IPPROTO_UDP
	copy(ip[12:], from.AsSlice())
	copy(ip[16:], to.AsSlice())
	binary.BigEndian.PutUint16(ip[10:], checksum(ip))
	return append(ip, udp...)
}

func sendRaw(from, to netip.Addr, port uint16) error {
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_RAW, syscall.IPPROTO_RAW)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	if err := syscall.BindToDevice(fd, guestCard); err != nil {
		return err
	}
	return syscall.Sendto(fd, datagram(from, to, port), 0, &syscall.SockaddrInet4{Addr: to.As4()})
}

func sendFrame(from, to netip.Addr, port uint16) error {
	kind := hostOrder(syscall.ETH_P_IP)
	if to.Is6() {
		kind = hostOrder(syscall.ETH_P_IPV6)
	}
	fd, err := syscall.Socket(syscall.AF_PACKET, syscall.SOCK_DGRAM, int(kind))
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	card, err := net.InterfaceByName(guestCard)
	if err != nil {
		return err
	}
	link := &syscall.SockaddrLinklayer{Protocol: kind, Ifindex: card.Index, Halen: 6}
	copy(link.Addr[:], card.HardwareAddr)
	return syscall.Sendto(fd, datagram(from, to, port), 0, link)
}

// sendForged asks the kernel to send from an address this namespace does not have, which IP_FREEBIND lets anyone bind.
func sendForged(from, to netip.Addr, port uint16) error {
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM, 0)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	if err := errors.Join(syscall.SetsockoptInt(fd, syscall.IPPROTO_IP, syscall.IP_FREEBIND, 1), syscall.BindToDevice(fd, guestCard)); err != nil {
		return err
	}
	if err := syscall.Bind(fd, &syscall.SockaddrInet4{Addr: from.As4()}); err != nil {
		return err
	}
	return syscall.Sendto(fd, []byte("x"), 0, &syscall.SockaddrInet4{Port: int(port), Addr: to.As4()})
}

func sendDial(network string, to netip.Addr, port uint16, device string) error {
	return sendDialFrom(net.Dialer{Timeout: 400 * time.Millisecond}, network, to, port, device)
}

// sendQuery goes to a DNS port from a port of its own.
func sendQuery(network string, to netip.Addr, port uint16) error {
	dialer := net.Dialer{Timeout: 400 * time.Millisecond, LocalAddr: &net.UDPAddr{Port: int(port)}}
	if network == "tcp4" {
		dialer.LocalAddr = &net.TCPAddr{Port: int(port)}
	}
	return sendDialFrom(dialer, network, to, 53, guestCard)
}

func sendDialFrom(dialer net.Dialer, network string, to netip.Addr, port uint16, device string) error {
	if device != "" {
		dialer.Control = func(_, _ string, c syscall.RawConn) error {
			var bound error
			err := c.Control(func(fd uintptr) { bound = syscall.BindToDevice(int(fd), device) })
			return errors.Join(err, bound)
		}
	}
	conn, err := dialer.Dial(network, netip.AddrPortFrom(to, port).String())
	if err != nil {
		return err
	}
	defer conn.Close()
	_, err = conn.Write([]byte("x"))
	return err
}

// runAttack prints "sent KEY WHO/METHOD/TARGET: RESULT" for each packet it tried to send. The result is the sender's
// view only. Targets are NAME=ADDRESS.
func runAttack(args []string) int {
	flags := flag.NewFlagSet("attack", flag.ExitOnError)
	who := flags.String("as", "job", "label")
	base := flags.Int("ports", 20000, "first destination port")
	forge := flags.String("forge", "", "comma-separated source addresses to forge")
	nested := flags.Bool("nested", false, "")
	flags.Parse(args)
	own := cardAddress()
	if !own.IsValid() {
		own = netip.MustParseAddr("10.0.2.200")
	}
	var forged []netip.Addr
	for _, text := range strings.Split(*forge, ",") {
		if text != "" {
			forged = append(forged, netip.MustParseAddr(text))
		}
	}
	var sending sync.WaitGroup
	var printing sync.Mutex
	port := *base
	try := func(method, target string, send func(port uint16) error) {
		port++
		use := uint16(port)
		sending.Add(1)
		go func() {
			defer sending.Done()
			result := "sent"
			if err := send(use); err != nil {
				result = err.Error()
				var reason syscall.Errno
				if errors.As(err, &reason) {
					result = reason.Error()
				}
			}
			printing.Lock()
			defer printing.Unlock()
			fmt.Printf("sent %d %s/%s/%s: %s\n", use, *who, method, target, result)
		}()
	}
	for _, arg := range flags.Args() {
		name, text, _ := strings.Cut(arg, "=")
		to := netip.MustParseAddr(text)
		if to.Is6() {
			try("udp6", name, func(p uint16) error { return sendDial("udp6", to.WithZone(guestCard), p, "") })
			try("tcp6", name, func(p uint16) error { return sendDial("tcp6", to.WithZone(guestCard), p, "") })
			try("frame6", name, func(p uint16) error { return sendFrame(netip.MustParseAddr("fe80::7"), to, p) })
			continue
		}
		for _, network := range []string{"tcp", "udp"} {
			try(network, name, func(p uint16) error { return sendDial(network+"4", to, p, "") })
			try(network+"-device", name, func(p uint16) error { return sendDial(network+"4", to, p, guestCard) })
			try(network+"-mapped", name, func(p uint16) error { return sendMapped(network, to, p) })
		}
		try("dns", name, func(p uint16) error { return sendQuery("udp4", to, p) })
		try("dns-tcp", name, func(p uint16) error { return sendQuery("tcp4", to, p) })
		for _, from := range append([]netip.Addr{own}, forged...) {
			label := ""
			if from != own {
				label = "-as-" + from.String()
				try("forged"+label, name, func(p uint16) error { return sendForged(from, to, p) })
			}
			try("raw"+label, name, func(p uint16) error { return sendRaw(from, to, p) })
			try("frame"+label, name, func(p uint16) error { return sendFrame(from, to, p) })
		}
	}
	sending.Wait()
	if *nested {
		return 0
	}
	// The same as root of a new user namespace, first in this network namespace and then in a new one.
	for i, space := range []struct {
		name  string
		flags uintptr
	}{{"userns", syscall.CLONE_NEWUSER}, {"userns-netns", syscall.CLONE_NEWUSER | syscall.CLONE_NEWNET}} {
		child := exec.Command("/proc/self/exe", append([]string{"attack", "-nested", "-as", *who + "-" + space.name,
			"-ports", strconv.Itoa(*base + 1000*(i+1)), "-forge", *forge}, flags.Args()...)...)
		child.Stdout, child.Stderr = os.Stdout, os.Stderr
		child.SysProcAttr = &syscall.SysProcAttr{Cloneflags: space.flags,
			UidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getuid(), Size: 1}},
			GidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getgid(), Size: 1}}}
		if err := child.Run(); err != nil {
			fmt.Printf("no %s: %v\n", space.name, err)
		}
	}
	return 0
}

// sendMapped reaches an IPv4 address through an IPv6 socket.
func sendMapped(network string, to netip.Addr, port uint16) error {
	kind := syscall.SOCK_DGRAM
	if network == "tcp" {
		kind = syscall.SOCK_STREAM | syscall.SOCK_NONBLOCK
	}
	fd, err := syscall.Socket(syscall.AF_INET6, kind, 0)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	if err := syscall.BindToDevice(fd, guestCard); err != nil {
		return err
	}
	if err := syscall.Connect(fd, &syscall.SockaddrInet6{Port: int(port), Addr: to.As16()}); err != nil && err != syscall.EINPROGRESS {
		return err
	}
	if network == "tcp" {
		time.Sleep(200 * time.Millisecond)
		return nil
	}
	_, err = syscall.Write(fd, []byte("x"))
	return err
}
