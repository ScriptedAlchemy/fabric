package main

import (
	"context"
	"net/netip"
	"testing"

	"golang.org/x/net/dns/dnsmessage"
)

func FuzzDNSReply(f *testing.F) {
	validA := dnsQuestion(f, dnsmessage.TypeA)
	validAAAA := dnsQuestion(f, dnsmessage.TypeAAAA)
	response := append([]byte(nil), validA...)
	response[2] |= 0x80

	// Malformed headers, questions, and compression-pointer loops.
	f.Add([]byte{})
	f.Add([]byte{0x12, 0x34, 0x01, 0x00, 0x00})
	f.Add(response)
	f.Add([]byte{0x12, 0x34, 0x01, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0, 0xc0, 0x0c})
	f.Add([]byte{0x12, 0x34, 0x01, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0, 0xc0, 0x0e, 0xc0, 0x0c})
	f.Add(validA[:len(validA)-1])
	f.Add(validA)
	f.Add(validAAAA)

	var ips []netip.Addr
	for i := range 48 {
		ips = append(ips, netip.AddrFrom4([4]byte{192, 0, 2, byte(i + 1)}))
		ips = append(ips, netip.AddrFrom16([16]byte{0xfd, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, byte(i + 1)}))
	}
	lookup := func(context.Context, string) ([]netip.Addr, error) {
		return ips, nil
	}

	f.Fuzz(func(t *testing.T, query []byte) {
		for _, tcp := range []bool{false, true} {
			reply := dnsReply(t.Context(), query, tcp, lookup)
			limit := 512
			if tcp {
				limit = 65535
			}
			if len(reply) > limit {
				t.Fatalf("tcp=%v reply length %d exceeds %d", tcp, len(reply), limit)
			}
			if reply == nil {
				continue
			}
			var msg dnsmessage.Message
			if err := msg.Unpack(reply); err != nil {
				t.Fatalf("tcp=%v unpacking reply: %v", tcp, err)
			}
			if !msg.Response || len(msg.Questions) != 1 {
				t.Fatalf("tcp=%v malformed reply: %v", tcp, msg)
			}
		}
	})
}
