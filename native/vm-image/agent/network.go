package main

import (
	"errors"
	"os"
	"strconv"
	"strings"
)

// A direct job boots with ip=dhcp, so the kernel's DHCP client has configured
// the NIC before init runs. The agent checks what it got and gives the job's
// root the resolver it learned.
func resolverFor(routes, pnp string) (string, error) {
	routed := false
	for _, line := range strings.Split(routes, "\n")[1:] {
		fields := strings.Fields(line)
		if len(fields) < 8 || fields[0] == "lo" || fields[1] != "00000000" || fields[7] != "00000000" {
			continue
		}
		const up, gateway = 0x1, 0x2
		if flags, err := strconv.ParseUint(fields[3], 16, 16); err == nil && flags&(up|gateway) == up|gateway {
			routed = true
		}
	}
	if !routed {
		return "", errors.New("the guest has no IPv4 default route: DHCP on its network interface got no answer")
	}
	var resolver strings.Builder
	named := false
	for _, line := range strings.Split(pnp, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && (fields[0] == "nameserver" || fields[0] == "domain") {
			named = named || fields[0] == "nameserver"
			resolver.WriteString(fields[0] + " " + fields[1] + "\n")
		}
	}
	if !named {
		return "", errors.New("the guest's DHCP lease names no DNS server")
	}
	return resolver.String(), nil
}

// configureResolver runs in the job's root. It replaces whatever /etc/resolv.conf
// the root holds, a symbolic link included, in the overlay's upper layer only.
func configureResolver() error {
	routes, err := os.ReadFile("/proc/net/route")
	if err != nil {
		return err
	}
	pnp, err := os.ReadFile("/proc/net/pnp")
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	resolver, err := resolverFor(string(routes), string(pnp))
	if err != nil {
		return err
	}
	if err := os.Remove("/etc/resolv.conf"); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.MkdirAll("/etc", 0755); err != nil {
		return err
	}
	return os.WriteFile("/etc/resolv.conf", []byte(resolver), 0644)
}
