import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { membershipDecoder, membershipProviderId, membershipWire, providerAddress } from "../src/membership.ts";
import { invalidateTransportSelection, selectTransports, transportCandidates } from "../src/transports.ts";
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

test("round trips beat speed within each transport, and the selection is cached until invalidated", async () => {
  const fixture = { ...peer, url: lan };
  let probes = 0;
  let reverse = false;
  const probe: TransportProbe = async candidate => {
    probes++;
    if (candidate.url === cable2.url) return reverse ? 0.2 : 0.02;
    if (candidate.url === cable1.url) return reverse ? 0.01 : 0.1;
    return reverse ? 0.005 : 0.4;
  };
  const { candidates: first } = await selectTransports(local, fixture, { probe });
  assert.deepEqual(first.map(route => route.url), [cable2.url, cable1.url, cable2.url, cable1.url, lan]);
  assert.deepEqual(first.map(route => route.rttMs), [0.02, 0.1, 0.02, 0.1, 0.4]);
  reverse = true;
  assert.deepEqual((await selectTransports(local, { ...fixture }, { probe })).candidates, first);
  assert.equal((await selectTransports(local, fixture, { kind: "tcp", probe })).candidates[0]?.url, cable2.url);
  assert.equal(probes, 5);
  invalidateTransportSelection(local, fixture, "rocev2");
  assert.equal((await selectTransports(local, fixture, { probe })).candidates[0]?.url, cable1.url);
  assert.equal(probes, 7);
  invalidateTransportSelection(local, fixture, "tcp");
  assert.equal((await selectTransports(local, fixture, { probe })).candidates[2]?.url, lan);
  assert.equal(probes, 10);
});

test("a delayed probe leaves the first connection free to proceed and updates the next selection", async () => {
  const fixture = { ...peer, id: membershipProviderId(`SHA256:${"b".repeat(64)}`) };
  const slower = Promise.withResolvers<number>();
  const probe: TransportProbe = route => route.url === cable2.url ? slower.promise : Promise.resolve(0.1);
  const { candidates: first } = await selectTransports(local, fixture, { probe, kind: "rocev2" });
  assert.equal(first[0]?.url, cable1.url);
  assert.equal(first[1]?.rttMs, undefined);
  slower.resolve(0.02);
  await setImmediate();
  assert.equal((await selectTransports(local, fixture, { probe, kind: "rocev2" })).candidates[0]?.url, cable2.url);
});
