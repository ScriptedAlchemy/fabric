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

test("a wildcard listener prefers the IPv4 chosen by the default route", async () => {
  const bind = await listenAddress("0.0.0.0:0", interfaces, async () => "192.168.4.10");
  assert.deepEqual(bind, { host: "0.0.0.0", port: 0, advertise: "192.168.4.10" });
});

test("an explicit listen address is advertised without probing the default route", async () => {
  const bind = await listenAddress("10.203.0.10:123", interfaces, async () => assert.fail("route was probed"));
  assert.deepEqual(bind, { host: "10.203.0.10", port: 123, advertise: "10.203.0.10" });
});

test("a network without a default route can still advertise its LAN or loopback", async () => {
  const noRoute = async () => undefined;
  const lan = await listenAddress("0.0.0.0:0", { lo: interfaces.lo, eth0: interfaces.eth0 }, noRoute);
  assert.equal(lan.advertise, "192.168.4.10");
  const loopback = await listenAddress("0.0.0.0:0", { lo: interfaces.lo }, noRoute);
  assert.equal(loopback.advertise, "127.0.0.1");
});
