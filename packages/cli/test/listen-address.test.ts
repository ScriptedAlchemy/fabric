import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import type { NetworkInterfaceInfo } from "node:os";
import test from "node:test";
import { membershipProviderId } from "@fabric/contract/membership";
import { transportCandidates } from "@fabric/contract/transports";
import { listenAddress, providerAnnouncements, providerNetwork, refreshProviderAddress } from "../src/membership.ts";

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

test("a wildcard listener shares its own verified Tailscale route without a host map", async () => {
  const ip = "100.90.4.1";
  let tunnel = [ipv4(ip)];
  const interfaces = () => ({ en0: [ipv4("192.168.1.10")], utun4: tunnel });
  const inventory = async () => ({ self: ip, addresses: new Map() });
  const read = providerNetwork("0.0.0.0:0", interfaces, inventory);
  const lan = { address: "192.168.1.10", prefix: 24, mbps: null };
  assert.deepEqual((await read()).links, [lan, { address: ip, prefix: 10, mbps: null }]);
  assert.deepEqual((await providerNetwork("192.168.1.10:0", interfaces, inventory)()).links, [lan]);
  tunnel = [ipv4("100.90.4.2")];
  assert.deepEqual((await read()).links, [lan], "an unrelated VPN also uses shared address space");
  tunnel = [];
  assert.deepEqual((await read()).links, [lan]);
});

test("an explicit Tailscale bind can reach an enrolled peer's alternate tailnet address", async () => {
  const host = "100.90.4.1";
  const other = "100.90.4.2";
  const port = 4096;
  const interfaces = () => ({ eth0: [ipv4("192.168.4.10")], utun4: [ipv4(other)],
    tailscale0: [{ ...ipv4(host), cidr: `${host}/32`, netmask: "255.255.255.255" }] });
  const lan = "https://192.168.1.2:4096";
  const tail = "https://100.111.4.2:4096";
  const peer = { id, url: lan, links: [{ url: lan, prefix: 24, mbps: null }, { url: tail, prefix: 10, mbps: null }] };
  const read = (self?: string) => providerNetwork(`${host}:${port}`, interfaces,
    async () => self ? { self, addresses: new Map() } : undefined)();

  for (const self of [undefined, other]) {
    const listener = await read(self);
    assert.deepEqual(listener.links, [{ address: host, prefix: 32, mbps: null }]);
    assert.deepEqual(transportCandidates(listener.links, peer).map(route => route.url), [lan]);
  }

  const listener = await read(host);
  const routes = transportCandidates(listener.links, peer);
  assert.deepEqual(routes.map(route => route.url), [tail, lan]);
  assert.equal(routes[0]?.local, host);
  assert.deepEqual(listener, { host, port, advertise: host, links: [{ address: host, prefix: 10, mbps: null }] });
});

test("a provider registers only changed addresses, retries failure and stops on shutdown", async () => {
  const stop = new AbortController();
  const initial = await listenAddress("0.0.0.0:0", { eth0: interfaces.eth0 });
  const next = await listenAddress("0.0.0.0:0", { eth1: interfaces.eth1 });
  let current = initial;
  const published: string[] = [];
  const offline = new Error("seed offline");
  let available = false;
  const refresh = refreshProviderAddress(initial, async () => current, async route => {
    if (!available) throw offline;
    published.push(route.advertise);
  }, stop.signal);
  await refresh();
  current = next;
  await assert.rejects(refresh(), error => error === offline);
  available = true;
  await Promise.all([refresh(), refresh()]);
  await refresh();
  current = initial;
  await refresh();
  stop.abort();
  current = next;
  await refresh();
  assert.deepEqual(published, ["10.203.0.10", "192.168.4.10"]);
});

const id = membershipProviderId("SHA256:" + "a".repeat(64));

test("a failed announcement retries on a stable network without publishing the address again", async () => {
  const stop = new AbortController();
  const initial = await listenAddress("0.0.0.0:0", { eth0: interfaces.eth0 });
  const next = await listenAddress("0.0.0.0:0", { eth1: interfaces.eth1 });
  let current = initial;
  const published: string[] = [], attempts: string[] = [], closed: string[] = [];
  const announcements = providerAnnouncements(stop.signal, async ({ url }) => {
    attempts.push(url);
    if (attempts.length % 2 === 1) throw new Error("address in use");
    return { multicast: true, close() { closed.push(url); } };
  });
  const announce = (ip: string) => announcements.announce({ id, url: `https://${ip}` }, ip);
  await announce(initial.advertise);
  const refresh = refreshProviderAddress(initial, async () => current, async route => {
    await announce(route.advertise);
    published.push(route.advertise);
  }, stop.signal, announce);
  assert.equal(announcements.pending, true);
  await refresh();
  assert.equal(announcements.pending, false, "startup recovery");
  await refresh();
  current = next;
  await refresh();
  assert.deepEqual(closed, [`https://${initial.advertise}`]);
  assert.equal(announcements.pending, true);
  await Promise.all([refresh(), refresh()]);
  assert.equal(announcements.pending, false, "recovery after successful registration");
  await refresh();
  stop.abort();
  assert.deepEqual(closed, [`https://${initial.advertise}`, `https://${next.advertise}`]);
  assert.deepEqual(attempts, [closed[0], closed[0], closed[1], closed[1]]);
  assert.deepEqual(published, [next.advertise]);
});

test("an explicit bind retains direct discovery until multicast recovers without rereading interfaces", async () => {
  const stop = new AbortController();
  const initial = await listenAddress("192.168.4.10:123", interfaces);
  const closed: number[] = [];
  let opens = 0;
  const announcements = providerAnnouncements(stop.signal, async () => {
    const attempt = ++opens;
    return { multicast: attempt === 3, close() { closed.push(attempt); } };
  });
  const announce = (ip: string) => announcements.announce({ id, url: `https://${ip}:123` }, ip);
  await announce(initial.advertise);
  const refresh = refreshProviderAddress(initial, async () => assert.fail("read interfaces"),
    async () => assert.fail("registered again"), stop.signal, announce);
  await refresh();
  assert.deepEqual(closed, [2]);
  await refresh();
  assert.deepEqual(closed, [2, 1]);
  assert.equal(announcements.pending, false);
  await refresh();
  stop.abort();
  assert.deepEqual(closed, [2, 1, 3]);
  assert.equal(opens, 3);
});

test("shutdown closes an announcement that finishes opening after cancellation", async () => {
  const stop = new AbortController();
  const opening = Promise.withResolvers<{ multicast: boolean; close(): void }>();
  const announcements = providerAnnouncements(stop.signal, () => opening.promise);
  const pending = announcements.announce({ id, url: "https://192.0.2.1" }, "192.0.2.1");
  stop.abort();
  let closed = 0;
  opening.resolve({ multicast: true, close() { closed++; } });
  await pending;
  assert.equal(closed, 1);
});
