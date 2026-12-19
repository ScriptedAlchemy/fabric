package main

import (
	"context"
	"net"
	"net/netip"
	"testing"

	"golang.org/x/net/dns/dnsmessage"
)

func dnsQuestion(t testing.TB, typ dnsmessage.Type) []byte {
	t.Helper()
	m := dnsmessage.Message{
		Header:    dnsmessage.Header{ID: 42, RecursionDesired: true},
		Questions: []dnsmessage.Question{{Name: dnsmessage.MustNewName("service.example."), Type: typ, Class: dnsmessage.ClassINET}},
	}
	query, err := m.Pack()
	if err != nil {
		t.Fatal(err)
	}
	return query
}

func readDNS(t *testing.T, wire []byte) dnsmessage.Message {
	t.Helper()
	var m dnsmessage.Message
	if err := m.Unpack(wire); err != nil {
		t.Fatal(err)
	}
	if !m.Response || !m.RecursionDesired || !m.RecursionAvailable || m.ID != 42 || len(m.Questions) != 1 || m.Questions[0].Name.String() != "service.example." {
		t.Fatalf("bad reply: %v", m)
	}
	return m
}

func TestDNSHostAddresses(t *testing.T) {
	ctx := t.Context()
	lookup := func(c context.Context, name string) ([]netip.Addr, error) {
		if c != ctx || name != "service.example." {
			t.Fatalf("lookup(%v, %q)", c, name)
		}
		var ips []netip.Addr
		for _, addr := range []string{"127.0.0.1", "::ffff:127.0.0.1", "::1", "169.254.1.2", "fe80::1", "ff02::1", "224.0.0.1", "0.0.0.0", "::", "255.255.255.255", "::ffff:100.64.0.2", "fd00::2"} {
			ips = append(ips, netip.MustParseAddr(addr))
		}
		return ips, nil
	}
	for _, typ := range []dnsmessage.Type{dnsmessage.TypeA, dnsmessage.TypeAAAA} {
		msg := readDNS(t, dnsReply(ctx, dnsQuestion(t, typ), false, lookup))
		if msg.RCode != dnsmessage.RCodeSuccess || len(msg.Answers) != 1 || msg.Answers[0].Header.Type != typ {
			t.Fatalf("wrong answers: %v", msg)
		}
		switch rr := msg.Answers[0].Body.(type) {
		case *dnsmessage.AResource:
			if netip.AddrFrom4(rr.A).String() != "100.64.0.2" {
				t.Fatal(rr)
			}
		case *dnsmessage.AAAAResource:
			if netip.AddrFrom16(rr.AAAA).String() != "fd00::2" {
				t.Fatal(rr)
			}
		}
	}
}

func TestDNSFailures(t *testing.T) {
	for _, tc := range []struct {
		err  error
		code dnsmessage.RCode
	}{
		{&net.DNSError{IsNotFound: true}, dnsmessage.RCodeNameError},
		{context.DeadlineExceeded, dnsmessage.RCodeServerFailure},
		{nil, dnsmessage.RCodeSuccess}, // Name exists with only IPv4 addresses.
	} {
		query := dnsQuestion(t, dnsmessage.TypeAAAA)
		wire := dnsReply(t.Context(), query, true, func(context.Context, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("192.0.2.1")}, tc.err
		})
		if m := readDNS(t, wire); m.RCode != tc.code || len(m.Answers) != 0 {
			t.Fatalf("error %v produced %v", tc.err, m)
		}
	}
}

func TestDNSInvalidQuestionsNeverResolve(t *testing.T) {
	query := dnsQuestion(t, dnsmessage.TypeA)
	for _, n := range []int{0, 10, len(query) - 1} {
		if dnsReply(t.Context(), query[:n], false, nil) != nil {
			t.Fatal("accepted incomplete DNS question")
		}
	}
	for offset, value := range map[int]byte{2: 0x80, 5: 2, 11: 1, 13: 0} {
		bad := append([]byte(nil), query...)
		bad[offset] = value
		if dnsReply(t.Context(), bad, false, nil) != nil {
			t.Fatalf("accepted invalid DNS packet at offset %d", offset)
		}
	}
	unsupported := dnsReply(t.Context(), dnsQuestion(t, dnsmessage.TypeMX), false, nil)
	if m := readDNS(t, unsupported); m.RCode != dnsmessage.RCodeNotImplemented {
		t.Fatal(m)
	}
}

func TestDNSRetryOverTCP(t *testing.T) {
	query := dnsQuestion(t, dnsmessage.TypeA)
	var ips []netip.Addr
	for i := range 48 {
		ips = append(ips, netip.AddrFrom4([4]byte{192, 0, 2, byte(i + 1)}))
	}
	lookup := func(context.Context, string) ([]netip.Addr, error) { return ips, nil }
	udp := dnsReply(t.Context(), query, false, lookup)
	if m := readDNS(t, udp); len(udp) > 512 || !m.Truncated || len(m.Answers) != 0 {
		t.Fatalf("expected truncation: %v", m)
	}
	tcp := dnsReply(t.Context(), query, true, lookup)
	if m := readDNS(t, tcp); m.Truncated || len(m.Answers) != len(ips) {
		t.Fatalf("expected full response: %v", m)
	}
}
