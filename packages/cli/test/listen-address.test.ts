import assert from "node:assert/strict";
import type { NetworkInterfaceInfo } from "node:os";
import test from "node:test";
import { parseProviderOptions } from "../src/provider-options.ts";
import { tailInventory } from "../src/fleet-config.ts";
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

test("a second interface on the main address's subnet is not declared as another link", async () => {
  // Measured on 2026-12-08: a host with wired 192.168.231.167 and Wi-Fi 192.168.231.26 on one /24 declared both.
  // A 2 GiB stream between the two Wi-Fi addresses then ran out its time, and the wired pair read 1,079 MiB/s one way
  // and 164 MiB/s the other.
  const host = { enP7s7: [ipv4("192.168.231.167")], wlP9s9: [ipv4("192.168.231.26")], rocep1s0f1: [ipv4("10.203.12.2")], lo: [ipv4("127.0.0.1", true)] };
  const speeds = new Map([["enP7s7", 10_000], ["rocep1s0f1", 200_000]]);
  const bind = await listenAddress("0.0.0.0:0", host, async () => "192.168.231.167", name => speeds.get(name));
  assert.equal(bind.advertise, "192.168.231.167");
  assert.deepEqual(bind.links.map(link => link.address), ["192.168.231.167", "10.203.12.2"]);
  // When the route uses the Wi-Fi address, that is the main address and the wired one is the duplicate.
  const viaWifi = await listenAddress("0.0.0.0:0", host, async () => "192.168.231.26", name => speeds.get(name));
  assert.deepEqual(viaWifi.links.map(link => link.address), ["192.168.231.26", "10.203.12.2"]);
});


test("tailnet binds and advertises only the active Tailscale IPv4, even before a peer joins", async () => {
  const ip = "100.64.8.12";
  const inventory = async () => tailInventory({ BackendState: "Running", TailscaleIPs: ["fd00::1", ip] });
  const bind = await listenAddress("tailnet:47401", interfaces, async () => assert.fail("LAN route was probed"), unknownSpeed, inventory);
  assert.deepEqual(bind, { host: ip, advertise: ip, port: 47401, links: [{ address: ip, prefix: 10, mbps: null }] });
  for (const command of ["up", "join"] as const) {
    assert.equal(parseProviderOptions(command, ["--listen", "tailnet:0"]).values["no-announce"], true);
    assert.throws(() => parseProviderOptions(command, ["--listen", "tailnet:65536"]), /--listen/);
  }
});

test("tailnet refuses to fall back to the LAN when Tailscale is absent, stopped or has no Tailscale IPv4", async () => {
  for (const status of [undefined, { BackendState: "Stopped", TailscaleIPs: ["100.64.8.12"] },
    { BackendState: "Running", TailscaleIPs: ["fd00::1", "192.168.4.10"] }]) {
    await assert.rejects(listenAddress("tailnet:0", interfaces, undefined, unknownSpeed, async () => tailInventory(status)), /running Tailscale/);
  }
});
