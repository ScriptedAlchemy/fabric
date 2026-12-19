package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"strings"

	"golang.org/x/net/dns/dnsmessage"
)

// On macOS the cgo resolver uses getaddrinfo, including the system's
// per-domain VPN routes. Keep the trailing dot from the guest's question
// so this lookup never appends the host's search domains.
func systemLookup(ctx context.Context, name string) ([]netip.Addr, error) {
	return net.DefaultResolver.LookupNetIP(ctx, "ip", name)
}

func dnsReply(ctx context.Context, query []byte, tcp bool, lookup func(context.Context, string) ([]netip.Addr, error)) []byte {
	var parser dnsmessage.Parser
	h, err := parser.Start(query)
	if err != nil || h.Response || h.Truncated || h.OpCode != 0 || h.RCode != 0 || len(query) > 65535 {
		return nil
	}
	q, err := parser.Question()
	if err != nil || parser.SkipQuestion() != dnsmessage.ErrSectionDone ||
		parser.SkipAnswer() != dnsmessage.ErrSectionDone || parser.SkipAuthority() != dnsmessage.ErrSectionDone ||
		parser.SkipAllAdditionals() != nil || strings.ContainsAny(q.Name.String(), "\x00\\") {
		return nil
	}
	reply := dnsmessage.Message{
		Header:    dnsmessage.Header{ID: h.ID, Response: true, RecursionDesired: h.RecursionDesired, RecursionAvailable: true},
		Questions: []dnsmessage.Question{q},
	}
	if q.Class != dnsmessage.ClassINET || (q.Type != dnsmessage.TypeA && q.Type != dnsmessage.TypeAAAA) {
		reply.RCode = dnsmessage.RCodeNotImplemented
	} else {
		ips, err := lookup(ctx, q.Name.String())
		if err == nil {
			reply.Answers = dnsAddresses(q, ips)
		} else if dnsErr, ok := errors.AsType[*net.DNSError](err); ok && dnsErr.IsNotFound {
			reply.RCode = dnsmessage.RCodeNameError
		} else {
			reply.RCode = dnsmessage.RCodeServerFailure
		}
	}
	wire, err := reply.Pack()
	if err != nil {
		return nil
	}
	// No EDNS negotiation. Send the complete RRset or request a TCP retry.
	if len(wire) > 65535 || (!tcp && len(wire) > 512) {
		reply.Truncated = true
		reply.Answers = nil
		wire, _ = reply.Pack()
	}
	return wire
}

func dnsAddresses(q dnsmessage.Question, ips []netip.Addr) []dnsmessage.Resource {
	var answers []dnsmessage.Resource
	for _, ip := range ips {
		ip = ip.Unmap()
		if !ip.IsGlobalUnicast() {
			continue
		}
		// getaddrinfo provides no TTL. Leave caching to the host.
		rr := dnsmessage.Resource{Header: dnsmessage.ResourceHeader{Name: q.Name, Class: q.Class}}
		switch {
		case q.Type == dnsmessage.TypeA && ip.Is4():
			rr.Body = &dnsmessage.AResource{A: ip.As4()}
		case q.Type == dnsmessage.TypeAAAA && ip.Is6():
			rr.Body = &dnsmessage.AAAAResource{AAAA: ip.As16()}
		default:
			continue
		}
		answers = append(answers, rr)
	}
	return answers
}
