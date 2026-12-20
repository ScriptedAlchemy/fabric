import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { invalidateTransportSelection, selectTransports } from "@fabric/contract/transports";
import { ProviderRegistry } from "@fabric/client/discovery-registry";
import { providerFixture } from "../../../test/provider-fixture.mjs";
import { nativeBackend, offer, providerCapabilities, providerId, publisherId } from "../../contract/test/fixtures.ts";
import { chooseFleet, typicalExecMs } from "../src/fleet-selection.ts";
import { locateSeed } from "../src/enrollment.ts";
import { routeLinks, tailInventory } from "../src/fleet-config.ts";

test("a faster endpoint with a different key receives no request and the enrolled route still works", async t => {
  const expected = await providerFixture(t);
  const other = await providerFixture(t);
  let wrongRequests = 0, connections = 0;
  other.server.on("request", () => wrongRequests++);
  other.server.on("connection", () => connections++);
  const alternate = { url: other.url, prefix: 8, mbps: null };
  const peer = { ...expected.address, links: [alternate] };
  const localLinks = [{ address: "127.0.0.1", prefix: 8, mbps: null }];
  const order = await selectTransports(localLinks, peer, { kind: "tcp", probe: async c => c.main ? 12 : 1 });
  assert.equal(order.candidates[0].url, other.url);
  const registry = new ProviderRegistry({ localLinks, client: {
    providers: async () => [peer], grant: async id => { assert.equal(id, expected.key.id); return expected.token; },
  } });
  await registry.refresh();
  assert.equal(registry.list()[0].state, "ready");
  assert.equal(registry.route(expected.key.id).origin, expected.url);
  assert.equal(connections, 1);
  assert.equal(wrongRequests, 0);
});

test("recovery asks known addresses for the new port and ignores other enrollments", async () => {
  const seed = { id: providerId, url: "https://192.168.1.2:4096", links: [
    { url: "https://192.168.1.2:4096", prefix: 24, mbps: null },
    { url: "https://100.90.4.2:4096", prefix: 10, mbps: null },
  ] };
  const moved = { id: providerId, url: "https://100.90.4.2:5000" };
  const stranger = { id: publisherId, url: moved.url };
  const local = "192.168.1.1";
  for (const ip of ["192.168.1.2", "100.90.4.2"]) {
    const answer = { id: providerId, url: `https://${ip}:5000` };
    const found = await locateSeed(seed, local, async (_network, peers) => peers?.has(ip) ? [stranger, answer] : []);
    assert.deepEqual(found, answer);
  }
  assert.deepEqual(await locateSeed(seed, local, async () => [stranger]), seed);
  assert.deepEqual(await locateSeed(seed, local, async () => { throw new Error("Offline"); }), seed);
  assert.deepEqual(await locateSeed(seed, local, async network => network === local ? [moved] : []), moved);
});

test("tailnet peer addresses compete with the original LAN path using frame cost", async () => {
  const inventory = tailInventory({ BackendState: "Running", TailscaleIPs: ["100.90.4.1"], Peer: {
    remote: { HostName: "builder", Online: true, TailscaleIPs: ["100.90.4.2"] },
  } });
  const { links, route } = routeLinks([{ address: "192.168.1.10", prefix: 24, mbps: 10000 }],
    new Map([[providerId, "builder"]]), inventory);
  const lan = "https://192.168.1.2:4096";
  const peer = route({ id: providerId, url: lan, links: [{ url: lan, prefix: 24, mbps: 10000 }] });
  const rank = async (main, tail) => {
    invalidateTransportSelection(links, peer);
    const selection = await selectTransports(links, peer, { kind: "tcp", probe: async c => c.main ? main : tail });
    return selection.candidates.map(c => c.url);
  };
  const vpn = "https://100.90.4.2:4096";
  assert.deepEqual(await rank(1, 2), [lan, vpn]);
  assert.deepEqual(await rank(60, 3), [vpn, lan]);
});

function host(id, architecture, responseMs, mbps, { cores = offer.freeCores, busy = 10 } = {}) {
  return {
    home: id, fabric: id, refreshMs: 10, route: { responseMs, mbps },
    view: { state: "ready", capabilities: { ...providerCapabilities, id, architecture, backends: [nativeBackend],
      limits: { ...providerCapabilities.limits, cores } },
      offer: { ...offer, provider: id, freeCores: cores, hostCpuPercent: busy } },
  };
}

test("placement responds to live CPU, memory, transfer volume and architecture before admission", () => {
  const local = host(providerId, "arm64", 4, 10000);
  const cloud = host(publisherId, "amd64", 60, 1000);
  const choose = options => chooseFleet([local, cloud], local.home, {
    size: { cpus: 4, memoryMiB: 512 }, native: false, transferBytes: 0, primaryOnly: false, ...options,
  });
  assert.equal(choose(), local);
  local.view.offer.hostCpuPercent = 90;
  assert.equal(choose(), cloud);
  local.view.offer.hostCpuPercent = 10;
  assert.equal(choose(), local);
  assert.equal(choose({ architecture: "amd64" }), cloud);
  cloud.route.responseMs = 1;
  assert.equal(choose(), cloud);
  assert.equal(choose({ transferBytes: 16 << 20 }), local);
  local.view.offer.freeMemoryMiB = 0;
  assert.equal(choose({ transferBytes: 16 << 20 }), cloud);
  cloud.view.offer.freeSlots = 0;
  assert.equal(choose(), undefined);
});

test("a short job stays on a near busy host instead of paying a far round trip", () => {
  const lan = host(providerId, "arm64", 15, 10000, { cores: 15, busy: 26 });
  const cloud = host(publisherId, "amd64", 230, 1000, { cores: 96, busy: 43 });
  const choose = (execMs, options) => chooseFleet([cloud, lan], lan.home, {
    size: { cpus: 13, memoryMiB: 512 }, native: false, transferBytes: 0, primaryOnly: false, execMs, ...options,
  });
  assert.equal(choose(3), lan);
  assert.equal(choose(undefined), lan, "cold start assumes a short job");
  assert.equal(choose(3_500), cloud, "with equal refresh times, the extra cores outweigh the route latency");
  lan.refreshMs = 95;
  cloud.refreshMs = 655;
  assert.equal(choose(3_500), lan, "refreshing offers for selection and admission takes longer than the expected CPU delay");
  assert.equal(choose(10_000), cloud, "a long job pays the round trip to avoid sharing CPUs");
  assert.equal(choose(10_000, { transferBytes: 64 << 20 }), lan, "large transfers can outweigh CPU contention");
  lan.view.offer.hostCpuPercent = 100;
  assert.equal(choose(3), lan, "even at saturation a tiny command can finish before a costly refresh");
  cloud.refreshMs = lan.refreshMs;
  assert.equal(choose(3), cloud, "with equal refresh times, saturation tips the choice");
  assert.equal(choose(3, { target: providerId }), lan);
});

test("reserved cores already reflected in host CPU use do not count twice", () => {
  const near = host(providerId, "arm64", 15, 10000, { cores: 20, busy: 32 });
  near.view.offer.freeCores = 15;
  const far = host(publisherId, "amd64", 230, 1000, { cores: 96 });
  const choose = () => chooseFleet([far, near], near.home, {
    size: { cpus: 13, memoryMiB: 512 }, native: false, transferBytes: 0, primaryOnly: false, execMs: 10_000,
  });
  assert.equal(choose(), near);
  near.view.offer.hostCpuPercent = 65;
  assert.equal(choose(), far);
});

test("a busier host with ample idle cores still wins on latency for a short job", () => {
  const near = host(providerId, "arm64", 10, 10000, { cores: 20, busy: 70 });
  const far = host(publisherId, "amd64", 60, 1000, { cores: 96, busy: 10 });
  assert.equal(chooseFleet([far, near], near.home, {
    size: { cpus: 1, memoryMiB: 512 }, native: false, transferBytes: 0, primaryOnly: false, execMs: 3,
  }), near);
});

test("only recent successful single-guest fleet runs of the same work set the expected run time", () => {
  let finished = 0;
  const run = (execMs, fields = {}) => ({ workload: "w", mode: "fleet", state: "succeeded", started: 0,
    finished: ++finished, resources: [{ provider: "p", execMs }], ...fields });
  assert.equal(typicalExecMs([], "w"), undefined);
  const noise = [run(9000, { workload: "other" }), run(9000, { state: "failed" }), run(9000, { finished: undefined }),
    run(9000, { mode: "local" }), run(9000, { resources: [{ provider: "p", execMs: 1 }, { provider: "q", execMs: 1 }] }),
    run(undefined)];
  assert.equal(typicalExecMs(noise, "w"), undefined);
  const history = [run(5000), run(5000), ...noise, run(2), run(3), run(4), run(9000, { state: "cancelled" }), run(40), run(1)];
  assert.equal(typicalExecMs(history.reverse(), "w"), 3);
});
