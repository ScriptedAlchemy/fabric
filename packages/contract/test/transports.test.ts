import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { membershipDecoder, membershipProviderId, membershipWire, providerAddress } from "../src/membership.ts";
import { frameTimeMs, invalidateTransportSelection, selectTransports, tcpRoundTrip, tcpRoundTripSamples, transportCandidates } from "../src/transports.ts";
import type { TransportProbe } from "../src/transports.ts";

const id = membershipProviderId(`SHA256:${"a".repeat(64)}`);
const lan = "https://192.168.231.63:47631";
const main = { url: lan, prefix: 24, mbps: 10_000 };
const cable1 = { url: "https://10.203.12.1:47631", prefix: 30, mbps: 200_000, roce: "mlx5_0" };
const cable2 = { url: "https://10.203.14.1:47631", prefix: 30, mbps: 100_000, roce: "mlx5_1" };
const other = { ...cable1, url: "https://10.203.12.5:47631" };
const local = [
  { address: "192.168.231.167", prefix: 24, mbps: 10_000 },
  { address: "10.203.12.2", prefix: 30, mbps: 200_000, roce: "mlx5_2" },
  { address: "10.203.14.2", prefix: 30, mbps: 100_000, roce: "mlx5_3" },
];
const peer = { id, url: lan, links: [main, cable1, cable2, other] };
const withoutRdma = local.map(({ roce: _roce, ...link }) => link);

test("provider membership parses one declaration for TCP and RoCEv2, including the main address", () => {
  const link = { ...cable1, roceProbe: { port: 45454, token: "b".repeat(64) } };
  const links = [link, { ...main, mbps: null }];
  assert.deepEqual(providerAddress({ id, url: lan, links }), { id, url: lan, links });
  const body = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  assert.deepEqual(membershipWire.registration(body({ url: lan, links })), { url: lan, links });
  assert.deepEqual(membershipWire.registration(body({ url: lan })), { url: lan });
  assert.throws(() => membershipWire.registration(body({ url: lan, links: [link, link] })), /Invalid membership field links/);
  for (const invalid of [
    [link, link],
    [{ ...link, url: "https://other.example:47631" }],
    [{ ...link, url: "https://10.203.12.1:443" }],
    [{ ...link, url: "http://10.203.12.1:47631" }],
    [{ ...link, mbps: -1 }],
    [{ ...link, prefix: 33 }],
    [{ ...link, roce: "/dev/mlx5" }],
    [{ ...link, roce: undefined }],
    [{ ...link, roceProbe: { ...link.roceProbe, port: 65536 } }],
    [{ ...link, roceProbe: { ...link.roceProbe, token: "short" } }],
  ]) {
    const input = new TextEncoder().encode(JSON.stringify({ id, url: lan, links: invalid }));
    assert.throws(() => membershipDecoder(providerAddress)(input), /Invalid membership field/);
  }
});

test("only mutually shared IPv4 subnets compete, and TCP works without RoCEv2 at either end", () => {
  const paths = transportCandidates(local, peer);
  assert.deepEqual(paths.map(route => [route.kind, route.url]), [
    ["rocev2", cable1.url], ["rocev2", cable2.url], ["tcp", cable1.url], ["tcp", cable2.url], ["tcp", lan],
  ]);
  assert.deepEqual(paths[1], {
    kind: "rocev2", local: "10.203.14.2", remote: "10.203.14.1", device: "mlx5_3", mbps: 100_000, url: cable2.url,
  });
  assert.deepEqual(transportCandidates(withoutRdma, peer).map(route => route.kind), ["tcp", "tcp", "tcp"]);
  assert.deepEqual(transportCandidates(local, { ...peer, links: [main] }).map(route => route.url), [lan]);
});

test("a frame's estimated time orders each transport: capacity decides between equal round trips", async () => {
  // Measured on the Acer on 2026-12-08: the 200 Gb/s cable and the LAN answered in 105.0 and 105.5 microseconds.
  const fixture = { ...peer, id: membershipProviderId(`SHA256:${"c".repeat(64)}`) };
  const probe: TransportProbe = async candidate => candidate.url === lan ? 0.1050 : candidate.url === cable1.url ? 0.1055 : 0.1060;
  const { candidates } = await selectTransports(local, fixture, { probe });
  assert.deepEqual(candidates.map(route => route.url), [cable1.url, cable2.url, cable1.url, cable2.url, lan]);
  assert.deepEqual(candidates.map(route => route.frameMs), [200_000, 100_000, 200_000, 100_000, 10_000].map((mbps, index) =>
    frameTimeMs([0.1055, 0.1060, 0.1055, 0.1060, 0.1050][index]!, mbps)));
  assert.ok(frameTimeMs(0.105, 200_000) < 0.15 && frameTimeMs(0.105, 10_000) > 0.9);
  // A link of unknown speed gets no credit for capacity.
  assert.equal(frameTimeMs(0.1, null), frameTimeMs(0.1, 1_000));
});

test("a slower round trip outweighs capacity, and the selection is cached until invalidated", async () => {
  const fixture = { ...peer, url: lan };
  let probes = 0;
  let reverse = false;
  const probe: TransportProbe = async candidate => {
    probes++;
    if (candidate.url === cable2.url) return reverse ? 9 : 0.02;
    if (candidate.url === cable1.url) return reverse ? 0.01 : 3;
    return reverse ? 0.005 : 20;
  };
  const { candidates: first } = await selectTransports(local, fixture, { probe });
  assert.deepEqual(first.map(route => route.url), [cable2.url, cable1.url, cable2.url, cable1.url, lan]);
  assert.deepEqual(first.map(route => route.rttMs), [0.02, 3, 0.02, 3, 20]);
  reverse = true;
  assert.deepEqual((await selectTransports(local, { ...fixture }, { probe })).candidates, first);
  assert.equal((await selectTransports(local, fixture, { kind: "tcp", probe })).candidates[0]?.url, cable2.url);
  assert.equal(probes, 5);
  invalidateTransportSelection(local, fixture, "rocev2");
  assert.equal((await selectTransports(local, fixture, { probe })).candidates[0]?.url, cable1.url);
  assert.equal(probes, 7);
  invalidateTransportSelection(local, fixture, "tcp");
  // The cable at 0.01 ms carries a frame sooner than the LAN at 0.005 ms, because the LAN is twenty times narrower.
  assert.deepEqual((await selectTransports(local, fixture, { probe })).candidates.slice(2).map(route => route.url), [cable1.url, lan, cable2.url]);
  assert.equal(probes, 10);
});

test("a delayed probe leaves the first connection free to proceed and updates the next selection", async () => {
  const fixture = { ...peer, id: membershipProviderId(`SHA256:${"b".repeat(64)}`) };
  const slower = Promise.withResolvers<number>();
  const probe: TransportProbe = route => route.url === cable2.url ? slower.promise : Promise.resolve(3);
  const { candidates: first } = await selectTransports(local, fixture, { probe, kind: "rocev2" });
  assert.equal(first[0]?.url, cable1.url);
  assert.equal(first[1]?.rttMs, undefined);
  slower.resolve(0.02);
  await setImmediate();
  assert.equal((await selectTransports(local, fixture, { probe, kind: "rocev2" })).candidates[0]?.url, cable2.url);
});

test("the TCP sample is the shortest of several handshakes, and a refused or aborted probe has none", async t => {
  let connections = 0;
  const server = createServer(socket => { connections++; socket.destroy(); }).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const route = { kind: "tcp", main: true, remote: "127.0.0.1", url: `https://127.0.0.1:${port}`, mbps: null } as const;
  const rtt = await tcpRoundTrip(route, new AbortController().signal);
  assert.ok(rtt !== undefined && rtt >= 0 && rtt < 1_000);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(connections, tcpRoundTripSamples);
  assert.equal(await tcpRoundTrip(route, AbortSignal.abort()), undefined);
  server.close();
  await new Promise(resolve => server.once("close", resolve));
  assert.equal(await tcpRoundTrip(route, new AbortController().signal), undefined);
});
