package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math/rand/v2"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"syscall"
)

// A job in a shared guest runs in a network namespace of its own, so it has its own loopback, ports and abstract
// sockets. With direct networking it also gets one end of a veth pair and an address of its own on QEMU's user network.
// Nothing translates that address, so Fabric's connection gate on the host tells the jobs apart by it. The guest
// routes between the pair and its network card. Its routing rules, which the job cannot reach, close private networks,
// the host, the guest itself and the other jobs.
//
// The rules match the job's address, so a job must not be able to forge another. Its network namespace therefore
// belongs to the guest's user namespace and not to the job's: root in the job has no raw or packet sockets and cannot
// change addresses or routes.

// QEMU's user network. Its DHCP server gives the guest a low address, so the upper half is free for jobs.
var (
	guestNetwork = netip.MustParsePrefix("10.0.2.0/24")
	jobNetwork   = netip.MustParsePrefix("10.0.2.128/25")
	guestDNS     = netip.MustParsePrefix("10.0.2.3/32")
)

const (
	firstJob, lastJob = 129, 254
	guestCard         = "eth0"
	// The kernel tries rules from low to high. The table of the guest's own addresses must come after the closed ranges.
	ruleDNS, ruleClosed, ruleLocal = 10, 20, 100
)

// closedNetworks are the ranges a job cannot reach. scripts/fleet-ci/start.sh closes the same ones to a whole guest.
var closedNetworks = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("10.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("127.0.0.0/8"), netip.MustParsePrefix("169.254.0.0/16"), netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.168.0.0/16"), netip.MustParsePrefix("224.0.0.0/3"),
}

// Values the syscall package does not define.
const (
	iflaNetNSFD, iflaInfoKind, iflaInfoData, vethInfoPeer = 28, 1, 2, 1
	fraDst, fraSrc, fraPriority, fraTable                 = 1, 2, 6, 15
	fraIPProto, fraDPortRange                             = 22, 24
	frActToTable, frActProhibit                           = 1, 8
)

// attr encodes one netlink attribute.
func attr(kind uint16, data ...[]byte) []byte {
	b := make([]byte, 4)
	for _, d := range data {
		b = append(b, d...)
	}
	binary.NativeEndian.PutUint16(b, uint16(len(b)))
	binary.NativeEndian.PutUint16(b[2:], kind)
	return append(b, make([]byte, -len(b)&3)...)
}

func attr32(kind uint16, v uint32) []byte {
	return attr(kind, binary.NativeEndian.AppendUint32(nil, v))
}

func attrName(kind uint16, name string) []byte { return attr(kind, append([]byte(name), 0)) }

// routeSocket configures the network namespace it was opened in.
type routeSocket int

func openRouteSocket() (routeSocket, error) {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, syscall.NETLINK_ROUTE)
	return routeSocket(fd), err
}

func (s routeSocket) close() { syscall.Close(int(s)) }

// change sends one request and returns the kernel's answer to it.
func (s routeSocket) change(kind, flags uint16, parts ...[]byte) error {
	msg := make([]byte, syscall.NLMSG_HDRLEN)
	for _, p := range parts {
		msg = append(msg, p...)
	}
	binary.NativeEndian.PutUint32(msg, uint32(len(msg)))
	binary.NativeEndian.PutUint16(msg[4:], kind)
	binary.NativeEndian.PutUint16(msg[6:], flags|syscall.NLM_F_REQUEST|syscall.NLM_F_ACK)
	if err := syscall.Sendto(int(s), msg, 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}); err != nil {
		return err
	}
	buf := make([]byte, 8192)
	for {
		n, _, err := syscall.Recvfrom(int(s), buf, 0)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			return err
		}
		answers, err := syscall.ParseNetlinkMessage(buf[:n])
		if err != nil {
			return err
		}
		for _, a := range answers {
			if a.Header.Type == syscall.NLMSG_ERROR && len(a.Data) >= 4 {
				if code := int32(binary.NativeEndian.Uint32(a.Data)); code != 0 {
					return syscall.Errno(-code)
				}
				return nil
			}
		}
	}
}

const create = syscall.NLM_F_CREATE | syscall.NLM_F_EXCL

// addPair makes a job's veth pair with the inner end, still down, in the namespace behind netns. The ends share one
// hardware address and use no ARP: each sends every packet to the other.
func (s routeSocket) addPair(outer, inner string, mac []byte, netns int) error {
	link := linkFlags(0, syscall.IFF_UP|syscall.IFF_NOARP)
	peer := attr(vethInfoPeer, linkFlags(0, syscall.IFF_NOARP), attrName(syscall.IFLA_IFNAME, inner), attr(syscall.IFLA_ADDRESS, mac), attr32(iflaNetNSFD, uint32(netns)))
	return s.change(syscall.RTM_NEWLINK, create, link, attrName(syscall.IFLA_IFNAME, outer), attr(syscall.IFLA_ADDRESS, mac),
		attr(syscall.IFLA_LINKINFO, attrName(iflaInfoKind, "veth"), attr(iflaInfoData, peer)))
}

// up starts an interface.
func (s routeSocket) up(index int) error {
	return s.change(syscall.RTM_NEWLINK, 0, linkFlags(index, syscall.IFF_UP))
}

// linkFlags names an interface, 0 for a new one, and the flags to set on it.
func linkFlags(index int, flags uint32) []byte {
	link := make([]byte, syscall.SizeofIfInfomsg)
	binary.NativeEndian.PutUint32(link[4:], uint32(index))
	binary.NativeEndian.PutUint32(link[8:], flags)
	binary.NativeEndian.PutUint32(link[12:], flags)
	return link
}

func (s routeSocket) addAddress(index int, at netip.Addr) error {
	head := []byte{syscall.AF_INET, 32, 0, syscall.RT_SCOPE_UNIVERSE}
	return s.change(syscall.RTM_NEWADDR, create, binary.NativeEndian.AppendUint32(head, uint32(index)),
		attr(syscall.IFA_LOCAL, at.AsSlice()), attr(syscall.IFA_ADDRESS, at.AsSlice()))
}

// addRoute sends everything for a prefix out of an interface, or refuses it without one.
func (s routeSocket) addRoute(index int, to netip.Prefix) error {
	msg := []byte{syscall.AF_INET, byte(to.Bits()), 0, 0, syscall.RT_TABLE_MAIN, syscall.RTPROT_STATIC, syscall.RT_SCOPE_LINK, syscall.RTN_UNICAST, 0, 0, 0, 0}
	if index == 0 {
		msg[6], msg[7] = syscall.RT_SCOPE_UNIVERSE, syscall.RTN_PROHIBIT
	} else {
		msg = append(msg, attr32(syscall.RTA_OIF, uint32(index))...)
	}
	if to.Bits() > 0 {
		msg = append(msg, attr(syscall.RTA_DST, to.Addr().AsSlice())...)
	}
	return s.change(syscall.RTM_NEWROUTE, create, msg)
}

type rule struct {
	priority uint32
	from, to netip.Prefix // the zero prefix is any address
	protocol byte         // 0 is any protocol, and otherwise port 53 of this one
	table    byte         // 0 refuses the packet
}

func (r rule) encode() []byte {
	msg := make([]byte, 12)
	msg[0], msg[4], msg[7] = syscall.AF_INET, r.table, frActToTable
	if r.table == 0 {
		msg[7] = frActProhibit
	}
	if r.from.IsValid() {
		msg[2] = byte(r.from.Bits())
		msg = append(msg, attr(fraSrc, r.from.Addr().AsSlice())...)
	}
	if r.to.IsValid() {
		msg[1] = byte(r.to.Bits())
		msg = append(msg, attr(fraDst, r.to.Addr().AsSlice())...)
	}
	if r.protocol != 0 {
		port := binary.NativeEndian.AppendUint16(binary.NativeEndian.AppendUint16(nil, 53), 53)
		msg = append(append(msg, attr(fraIPProto, []byte{r.protocol})...), attr(fraDPortRange, port)...)
	}
	return append(append(msg, attr32(fraPriority, r.priority)...), attr32(fraTable, uint32(r.table))...)
}

// jobRules are the guest's rules for every job, in the order they are added.
func jobRules() []rule {
	rules := []rule{{priority: ruleLocal, table: syscall.RT_TABLE_LOCAL}}
	for _, protocol := range []byte{syscall.IPPROTO_UDP, syscall.IPPROTO_TCP} {
		rules = append(rules, rule{priority: ruleDNS, from: jobNetwork, to: guestDNS, protocol: protocol, table: syscall.RT_TABLE_MAIN})
	}
	for i, network := range closedNetworks {
		rules = append(rules, rule{priority: ruleClosed + uint32(i), from: jobNetwork, to: network})
	}
	return rules
}

func sysctl(path, value string) error {
	path = filepath.Join("/proc/sys/net", path)
	if now, err := os.ReadFile(path); err == nil && string(now) == value+"\n" {
		return nil
	}
	return os.WriteFile(path, []byte(value), 0)
}

// openGuest makes the guest route for its jobs. Every job does all of it, so it does not matter which one is first.
func (s routeSocket) openGuest() error {
	for _, r := range jobRules() {
		if err := s.change(syscall.RTM_NEWRULE, create, r.encode()); err != nil && err != syscall.EEXIST {
			return fmt.Errorf("add a routing rule: %w", err)
		}
	}
	// The first rule the kernel made, now replaced by the one at ruleLocal, would let a job reach the guest itself.
	first := rule{table: syscall.RT_TABLE_LOCAL}
	if err := s.change(syscall.RTM_DELRULE, 0, first.encode()); err != nil && err != syscall.ENOENT {
		return fmt.Errorf("move the local routing rule: %w", err)
	}
	// QEMU asks for each job's hardware address. The guest answers at once with its own.
	return errors.Join(sysctl("ipv4/neigh/"+guestCard+"/proxy_delay", "0"), sysctl("ipv4/conf/"+guestCard+"/proxy_arp", "1"),
		sysctl("ipv4/ip_forward", "1"))
}

// cardAddress is the guest's IPv4 address, or invalid in a guest without a network.
func cardAddress() netip.Addr {
	card, err := net.InterfaceByName(guestCard)
	if err != nil {
		return netip.Addr{}
	}
	addresses, _ := card.Addrs()
	for _, address := range addresses {
		if at, err := netip.ParsePrefix(address.String()); err == nil && at.Addr().Is4() {
			return at.Addr()
		}
	}
	return netip.Addr{}
}

// connectJob joins the namespace behind netns to the guest's network and returns the job's address. The kernel refuses
// a second interface of one name, which makes the name the claim on its address. All of it goes with the namespace.
func (s routeSocket) connectJob(netns int) (netip.Addr, error) {
	if err := s.openGuest(); err != nil {
		return netip.Addr{}, err
	}
	base := jobNetwork.Addr().As4()
	// A random start keeps a new job from taking over the address, and so the recent use, of one that just ended.
	const count = lastJob - firstJob + 1
	for i, start := 0, rand.IntN(count); i < count; i++ {
		base[3] = byte(firstJob + (start+i)%count)
		at, name := netip.AddrFrom4(base), "job"+strconv.Itoa(int(base[3]))
		err := s.addPair(name, guestCard, []byte{2, 0xfa, base[0], base[1], base[2], base[3]}, netns)
		if err == syscall.EEXIST {
			continue
		}
		if err == syscall.EOPNOTSUPP {
			return at, errors.New("the guest kernel has no veth. Update Fabric on this machine")
		}
		if err != nil {
			return at, fmt.Errorf("make the job's network interface: %w", err)
		}
		outer, err := net.InterfaceByName(name)
		if err != nil {
			return at, err
		}
		return at, errors.Join(sysctl("ipv6/conf/"+name+"/disable_ipv6", "1"), s.addRoute(outer.Index, netip.PrefixFrom(at, 32)))
	}
	return netip.Addr{}, fmt.Errorf("this guest already runs %d jobs with a network", count)
}

// enterLoopback moves the calling thread to a network that has nothing but its own loopback.
func enterLoopback() error {
	if err := syscall.Unshare(syscall.CLONE_NEWNET); err != nil {
		return err
	}
	inside, err := openRouteSocket()
	if err != nil {
		return err
	}
	defer inside.close()
	return inside.up(1)
}

// enterJobNetwork moves the calling thread, which must be locked, into a new network namespace for the job. What that
// thread starts is in there too.
func enterJobNetwork() error {
	outside, err := openRouteSocket()
	if err != nil {
		return err
	}
	defer outside.close()
	card := cardAddress()
	if card.IsValid() && !guestNetwork.Contains(card) {
		return fmt.Errorf("%s has %s. A job needs a guest on QEMU's network %s", guestCard, card, guestNetwork)
	}
	home, err := os.Open("/proc/thread-self/ns/net")
	if err != nil {
		return err
	}
	defer home.Close()
	if err := syscall.Unshare(syscall.CLONE_NEWNET); err != nil {
		return err
	}
	inside, err := openRouteSocket()
	if err != nil {
		return err
	}
	defer inside.close()
	if err := inside.up(1); err != nil {
		return fmt.Errorf("start loopback: %w", err)
	}
	if !card.IsValid() {
		return nil
	}
	own, err := os.Open("/proc/thread-self/ns/net")
	if err != nil {
		return err
	}
	defer own.Close()
	// The guest's settings are under /proc/sys of its own namespace.
	if err := setNetwork(home); err != nil {
		return err
	}
	at, err := outside.connectJob(int(own.Fd()))
	if err := errors.Join(err, setNetwork(own)); err != nil {
		return err
	}
	inner, err := net.InterfaceByName(guestCard)
	if err != nil {
		return err
	}
	if err := sysctl("ipv6/conf/"+guestCard+"/disable_ipv6", "1"); err != nil {
		return err
	}
	if err := inside.up(inner.Index); err != nil {
		return fmt.Errorf("start the job's network interface: %w", err)
	}
	if err := inside.addAddress(inner.Index, at); err != nil {
		return fmt.Errorf("set the job's address: %w", err)
	}
	// The guest's rules are what closes these networks: a socket bound to the interface gets past its own routes. The
	// routes make an ordinary connection fail at once, where the guest's refusals are limited to one a second.
	routes := []error{inside.addRoute(inner.Index, guestDNS), inside.addRoute(inner.Index, netip.PrefixFrom(netip.IPv4Unspecified(), 0))}
	for _, network := range closedNetworks {
		routes = append(routes, inside.addRoute(0, network))
	}
	if err := errors.Join(routes...); err != nil {
		return fmt.Errorf("set the job's routes: %w", err)
	}
	return nil
}

func setNetwork(ns *os.File) error {
	if _, _, e := syscall.RawSyscall(sysSetns, ns.Fd(), syscall.CLONE_NEWNET, 0); e != 0 {
		return e
	}
	return nil
}
