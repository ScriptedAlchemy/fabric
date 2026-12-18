import assert from "node:assert/strict";
import test from "node:test";
import { invalidateTransportSelection, selectTransports } from "@fabric/contract/transports";
import { ProviderRegistry } from "@fabric/client/discovery-registry";
import { providerFixture } from "../../../test/provider-fixture.mjs";
import { nativeBackend, offer, providerCapabilities, providerId, publisherId } from "../../contract/test/fixtures.ts";
import { chooseFleet } from "../src/fleet-selection.ts";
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

test("placement responds to live CPU, memory, transfer volume and architecture before admission", () => {
  const make = (id, architecture, responseMs, mbps) => ({
    home: id, fabric: id, route: { responseMs, mbps },
    view: { state: "ready", capabilities: { ...providerCapabilities, id, architecture, backends: [nativeBackend] },
      offer: { ...offer, provider: id, hostCpuPercent: 10 } },
  });
  const local = make(providerId, "arm64", 4, 10000);
  const cloud = make(publisherId, "amd64", 60, 1000);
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
