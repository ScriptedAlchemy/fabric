package main

import (
	"strings"
	"testing"
)

const routeHeader = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n"

func TestResolverForTakesTheLeaseTheKernelConfigured(t *testing.T) {
	routes := routeHeader +
		"eth0\t00000000\t0202000A\t0003\t0\t0\t0\t00000000\t0\t0\t0\n" +
		"eth0\t0002000A\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0\n"
	pnp := "#PROTO: DHCP\ndomain example.test\nnameserver 10.0.2.3\nbootserver 10.0.2.2\n"
	resolver, err := resolverFor(routes, pnp)
	if err != nil {
		t.Fatal(err)
	}
	if resolver != "domain example.test\nnameserver 10.0.2.3\n" {
		t.Fatalf("resolver %q", resolver)
	}
}

func TestResolverForRefusesAGuestWithoutALease(t *testing.T) {
	lease := "#PROTO: DHCP\nnameserver 192.168.64.1\n"
	defaultRoute := routeHeader + "enp0s1\t00000000\t0140A8C0\t0003\t0\t0\t0\t00000000\t0\t0\t0\n"
	for name, test := range map[string]struct{ routes, pnp, reason string }{
		"no interface":  {routeHeader, "", "no IPv4 default route"},
		"no gateway":    {routeHeader + "eth0\t00000000\t00000000\t0001\t0\t0\t0\t00000000\t0\t0\t0\n", lease, "no IPv4 default route"},
		"route down":    {routeHeader + "eth0\t00000000\t0202000A\t0002\t0\t0\t0\t00000000\t0\t0\t0\n", lease, "no IPv4 default route"},
		"loopback only": {routeHeader + "lo\t00000000\t0100007F\t0003\t0\t0\t0\t00000000\t0\t0\t0\n", lease, "no IPv4 default route"},
		"no resolver":   {defaultRoute, "#PROTO: DHCP\nbootserver 192.168.64.1\n", "no DNS server"},
	} {
		if _, err := resolverFor(test.routes, test.pnp); err == nil || !strings.Contains(err.Error(), test.reason) {
			t.Errorf("%s: got %v, want %q", name, err, test.reason)
		}
	}
	if resolver, err := resolverFor(defaultRoute, lease); err != nil || resolver != "nameserver 192.168.64.1\n" {
		t.Fatalf("resolver %q, %v", resolver, err)
	}
}
