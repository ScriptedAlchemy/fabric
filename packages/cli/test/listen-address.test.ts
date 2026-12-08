import assert from "node:assert/strict";
import type { NetworkInterfaceInfo } from "node:os";
import test from "node:test";
import { listenAddress } from "../src/membership.ts";

function ipv4(address: string, internal = false): NetworkInterfaceInfo {
  return { address, family: "IPv4", internal, netmask: "255.255.255.0", cidr: `${address}/24`, mac: "00:00:00:00:00:00" };
}

const interfaces = {
  docker0: [ipv4("172.17.0.1")],
  eth1: [ipv4("10.203.0.10")],
  eth0: [ipv4("192.168.4.10")],
  lo: [ipv4("127.0.0.1", true)],
};
const unknownSpeed = () => undefined;

test("a wildcard listener prefers the IPv4 chosen by the default route", async () => {
  const bind = await listenAddress("0.0.0.0:0", interfaces, async () => "192.168.4.10", unknownSpeed);
  assert.deepEqual(bind, { host: "0.0.0.0", port: 0, advertise: "192.168.4.10", links: [
    { address: "192.168.4.10", prefix: 24, mbps: null },
    { address: "10.203.0.10", prefix: 24, mbps: null },
  ] });
});

test("a wildcard listener declares physical interfaces beside its default route", async () => {
  const speeds = new Map([["eth0", 10_000], ["eth1", 200_000], ["docker0", 200_000]]);
  const speed = (name: string) => speeds.get(name);
  const route = async () => "192.168.4.10";
  const bind = await listenAddress("0.0.0.0:0", interfaces, route, speed);
  assert.deepEqual(bind, { host: "0.0.0.0", port: 0, advertise: "192.168.4.10", links: [
    { address: "192.168.4.10", prefix: 24, mbps: 10_000 },
    { address: "10.203.0.10", prefix: 24, mbps: 200_000 },
  ] });
  assert.deepEqual(await listenAddress("192.168.4.10:123", interfaces, route, speed), {
    host: "192.168.4.10", port: 123, advertise: "192.168.4.10",
    links: [{ address: "192.168.4.10", prefix: 24, mbps: 10_000 }],
  });
});

test("an explicit listen address is advertised without probing the default route", async () => {
  const bind = await listenAddress("10.203.0.10:123", interfaces, async () => assert.fail("route was probed"), unknownSpeed);
  assert.deepEqual(bind, { host: "10.203.0.10", port: 123, advertise: "10.203.0.10",
    links: [{ address: "10.203.0.10", prefix: 24, mbps: null }] });
});

test("a network without a default route can still advertise its LAN or loopback", async () => {
  const noRoute = async () => undefined;
  const lan = await listenAddress("0.0.0.0:0", { lo: interfaces.lo, eth0: interfaces.eth0 }, noRoute);
  assert.equal(lan.advertise, "192.168.4.10");
  const loopback = await listenAddress("0.0.0.0:0", { lo: interfaces.lo }, noRoute);
  assert.equal(loopback.advertise, "127.0.0.1");
});

test("a VPN tunnel that owns the default route does not displace the LAN address", async () => {
  const laptop = { lo0: [ipv4("127.0.0.1", true)], en0: [ipv4("192.168.231.92")], utun4: [ipv4("100.64.8.11")] };
  const bind = await listenAddress("0.0.0.0:0", laptop, async () => "100.64.8.11");
  assert.equal(bind.advertise, "192.168.231.92");
});

test("container bridges and tailscale are skipped on a host whose route uses the LAN", async () => {
  const lanHost = {
    lo: [ipv4("127.0.0.1", true)],
    "br-732407890d1f": [ipv4("192.168.16.1")],
    tailscale0: [ipv4("100.64.8.12")],
    enP2p1s0f0np0: [ipv4("10.203.0.1")],
    enP7s7: [ipv4("192.168.231.63")],
  };
  assert.equal((await listenAddress("0.0.0.0:0", lanHost, async () => "192.168.231.63")).advertise, "192.168.231.63");
  assert.equal((await listenAddress("0.0.0.0:0", lanHost, async () => undefined)).advertise, "10.203.0.1");
});

test("a host with only a tunnel still advertises it", async () => {
  const bind = await listenAddress("0.0.0.0:0", { utun0: [ipv4("100.64.0.5")] }, async () => "100.64.0.5");
  assert.equal(bind.advertise, "100.64.0.5");
});
