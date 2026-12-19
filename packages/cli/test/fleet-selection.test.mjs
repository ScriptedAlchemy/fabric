import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { offer, providerCapabilities, providerId } from "../../contract/test/fixtures.ts";
import { fleetConfig, parseFleetConfig, routeLinks, tailInventory } from "../src/fleet-config.ts";
import { chooseFleet, uniqueMembers } from "../src/fleet-selection.ts";
import { selectDirectNetworkingProviders } from "../src/fleet.ts";
import { parseRunArgs } from "../src/run.ts";

const secondId = `SHA256:${"c".repeat(64)}`;

test("extra fleets require a private, strict configuration and explicit provider IDs", async t => {
  const home = await mkdtemp(join(tmpdir(), "fleet-config-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "fleets.json");
  assert.deepEqual((await fleetConfig(home)).sources, [{ home }]);
  await writeFile(path, '{"homes":[],"homes":[]}', { mode: 0o600 });
  await assert.rejects(fleetConfig(home), /Invalid fleets.json/);
  const extra = { home: "/extra", providers: [providerId] };
  await writeFile(path, JSON.stringify({ homes: [extra] }));
  assert.deepEqual((await fleetConfig(home)).sources, [{ home }, { home: "/extra", providers: new Set([providerId]) }]);
  for (const invalid of [{ homes: null }, { homes: [extra, extra] }, { homes: [{ ...extra, home }] },
    { homes: [{ ...extra, providers: [] }] }, { homes: [{ ...extra, providers: ["bad"] }] },
    { homes: [{ ...extra, home: "relative" }] }, { homes: [{ ...extra, other: 1 }] }, { tailnet: null }]) {
    assert.throws(() => parseFleetConfig(home, invalid));
  }
});

test("only an unambiguous online tailnet name adds a route and the enrolled endpoint stays intact", () => {
  const { names } = parseFleetConfig("/main", { tailnet: { [providerId]: "Build.Example.", [secondId]: "build" } });
  const peer = (ip, dns) => ({ HostName: "Build", DNSName: dns, Online: true, TailscaleIPs: [ip] });
  const inventory = tailInventory({ BackendState: "Running", TailscaleIPs: ["100.64.1.1"], Peer: {
    a: peer("100.64.1.2", "build.example."), b: peer("100.64.1.3", "build.other."),
    c: { ...peer("100.64.1.4", "build.example."), Online: false },
  } });
  const { links, route } = routeLinks([], names, inventory);
  assert.equal(links[0].address, "100.64.1.1");
  const original = { id: providerId, url: "https://192.168.1.3:4567" };
  const routed = route(original);
  assert.deepEqual(routed, { ...original, links: [{ url: "https://100.64.1.2:4567", prefix: 10, mbps: null }] });
  assert.equal(route(routed), routed);
  assert.equal(route({ ...original, id: secondId }).links, undefined);
  assert.equal(routeLinks([], names).route(original), original);
});

test("a LAN-only member stays on its enrolled route and drops out when unreachable", () => {
  const inventory = tailInventory({ BackendState: "Running", TailscaleIPs: ["100.64.1.1"], Peer: {
    other: { HostName: "laptop", Online: true, TailscaleIPs: ["100.64.1.2"] },
  } });
  const { route } = routeLinks([], new Map([[secondId, "laptop"]]), inventory);
  const peer = { id: providerId, name: "laptop", url: "https://192.168.1.3:4567" };
  assert.equal(route(peer), peer);
  const member = { home: "/main", fabric: "local", refreshMs: 10,
    view: { state: "ready", capabilities: { ...providerCapabilities, ...peer }, offer } };
  const job = { size: {}, native: false, primaryOnly: false, transferBytes: 0 };
  assert.equal(chooseFleet([member], member.home, job), member);
  const away = { ...member, view: { ...peer, state: "unreachable" } };
  assert.equal(chooseFleet([away], member.home, job), undefined);
  assert.throws(() => chooseFleet([away], member.home, { ...job, target: peer.id }), /No ready provider/);
  assert.equal(chooseFleet(uniqueMembers([[away], [member]]), member.home, { ...job, target: peer.id }), member);
});

test("additional fleets keep explicit placement and live workspace restrictions", () => {
  const member = (home, id, responseMs) => ({ home, fabric: home, refreshMs: 10, route: { responseMs, mbps: 1000 },
    view: { state: "ready", capabilities: { ...providerCapabilities, id }, offer: { ...offer, provider: id } } });
  const primary = member("/main", providerId, 15);
  const extra = member("/extra", secondId, 1);
  const members = uniqueMembers([[primary], [extra, member("/extra", providerId, 1)]]);
  assert.deepEqual(members, [primary, extra]);
  const choose = options => chooseFleet(members, primary.home, { size: {}, native: false, primaryOnly: false, transferBytes: 0, ...options });
  assert.equal(choose({}), extra);
  assert.equal(choose({ primaryOnly: true }), undefined);
  assert.equal(choose({ target: primary.view.capabilities.id }), primary);
  assert.throws(() => choose({ target: extra.view.capabilities.id, primaryOnly: true }), /additional fleet/);
  assert.throws(() => choose({ target: providerCapabilities.name }), /Multiple ready providers/);
  extra.view.offer.freeSlots = 0;
  assert.equal(choose({}), primary);
  assert.equal(choose({ native: true }), undefined);
  assert.equal(parseRunArgs(["--no-project", "true"], true).preset, "fleet");
  assert.equal(parseRunArgs(["--no-project", "--local", "true"], true).preset, "local");
  assert.equal(parseRunArgs(["--no-project", "true"]).preset, "local");
});

test("a direct native Span rejects an incompatible member before launch and keeps Wasm fallback available", () => {
  const ready = { capabilities: { name: "ready", directNetworking: true } };
  const blocked = { capabilities: { name: "blocked", directNetworking: true, nativeNetworkRefusal: "upgrade helper" } };
  const members = [ready, blocked];
  assert.throws(() => selectDirectNetworkingProviders(members, "direct", true, "span", true), /blocked: upgrade helper/);
  assert.deepEqual(selectDirectNetworkingProviders(members, "direct", false, "fleet", true), [ready]);
  assert.deepEqual(selectDirectNetworkingProviders(members, "direct", true, "span", false), members);
  assert.deepEqual(selectDirectNetworkingProviders(members, "isolated", true, "span", true), members);
});
