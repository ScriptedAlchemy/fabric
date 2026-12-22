import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { offer, providerCapabilities, providerId } from "../../contract/test/fixtures.ts";
import { fleetConfig, fleetSources, parseFleetConfig, routeLinks, tailInventory } from "../src/fleet-config.ts";
import { chooseFleet, fleetMembers, uniqueMembers } from "../src/fleet-selection.ts";
import { providerListing } from "../src/membership.ts";
import { unknownProviderMessage } from "../src/provider-names.ts";
import { fleetMachines, machineHosts } from "../src/status.ts";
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
  assert.ok(process.env.FABRIC_HOME);
  assert.deepEqual(await fleetSources(home), [{ home }], "an explicit home bypasses the multi-home configuration");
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

test("a refused provider name lists ready names, close matches and why a known provider is not ready", () => {
  const ready = (name, id) => ({ state: "ready", capabilities: { ...providerCapabilities, name, id }, offer });
  const views = [ready("ubuntu-main", providerId), ready("mac-lan", secondId),
    { state: "unreachable", id: `SHA256:${"d".repeat(64)}`, name: "builder-a", why: "connect ECONNREFUSED", fix: "Start fabric join on builder-a.", lastSeen: 0 }];
  const member = view => ({ home: "/main", fabric: "lab", refreshMs: 1, view });
  assert.equal(unknownProviderMessage(views, "ubuntu-mian"),
    "No ready provider named ubuntu-mian. Did you mean ubuntu-main? Ready providers: mac-lan, ubuntu-main. Check fabric status.");
  assert.equal(unknownProviderMessage(views, "builder-a"),
    "No ready provider named builder-a. builder-a is enrolled but unreachable: connect ECONNREFUSED. Start fabric join on builder-a. Ready providers: mac-lan, ubuntu-main.");
  assert.equal(unknownProviderMessage(views, "no-such-box"), "No ready provider named no-such-box. Ready providers: mac-lan, ubuntu-main. Check fabric status.");
  assert.match(unknownProviderMessage([ready("twin", providerId), ready("twin", secondId)], "twin"), new RegExp(`Use a provider ID: ${providerId}, ${secondId}`));
  assert.throws(() => chooseFleet(views.map(member), "/main", { size: {}, native: false, primaryOnly: false, transferBytes: 0, target: "mac" }),
    /No ready provider named mac\. Did you mean mac-lan\?/);
});

test("fabric ls and fabric status list the same providers across configured homes", async () => {
  const thirdId = `SHA256:${"e".repeat(64)}`;
  const ready = (name, id) => ({ state: "ready", capabilities: { ...providerCapabilities, name, id }, offer });
  const homes = {
    "/main": [ready("ubuntu-main", providerId), ready("mac-lan", secondId)],
    // The extra home repeats the primary's provider, and lists one it was not configured to use.
    "/extra": [ready("ubuntu-main", providerId), ready("builder-b", thirdId), ready("stranger", `SHA256:${"f".repeat(64)}`)],
  };
  const discover = async home => ({ enrollment: { fabricName: home.slice(1) }, refreshMs: 1, self: { id: providerId },
    registry: { list: () => homes[home], route: () => undefined, target: () => undefined } });
  const sources = [{ home: "/main" }, { home: "/extra", providers: new Set([providerId, thirdId]) }];
  const fleet = await fleetMembers(sources, discover);
  const partial = await fleetMembers(sources, home => {
    if (home === "/extra") throw new Error("connect ECONNREFUSED");
    return discover(home);
  });
  assert.deepEqual(partial.warnings, ["Discovery failed for Fabric home /extra · connect ECONNREFUSED"]);
  assert.deepEqual(fleetMachines(partial).map(m => m.id).sort(), [providerId, secondId].sort());
  const statusIds = fleetMachines(fleet).map(machine => machine.id).sort();
  assert.deepEqual(statusIds, [providerId, secondId, thirdId].sort());
  const previous = process.env.FABRIC_HOME;
  delete process.env.FABRIC_HOME;
  const home = await mkdtemp(join(tmpdir(), "fleet-listing-"));
  try {
    await writeFile(join(home, "fleets.json"), JSON.stringify({ homes: [{ home: "/extra", providers: [providerId, thirdId] }] }), { mode: 0o600 });
    homes[home] = homes["/main"];
    const listing = await providerListing(home, discover);
    assert.deepEqual(listing.entries.map(entry => entry.view.capabilities.id).sort(), statusIds);
    assert.deepEqual(listing.entries.map(entry => entry.fabric).sort(), ["extra", home.slice(1), home.slice(1)].sort());
  } finally {
    if (previous === undefined) delete process.env.FABRIC_HOME;
    else process.env.FABRIC_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("a machine enrolled in two fleets counts once, with its larger offer and both names", async () => {
  const studio = "a".repeat(64), builders = "b".repeat(64), builder = "f".repeat(64);
  const ready = (name, id, host, freeCores) => ({ state: "ready", capabilities: { ...providerCapabilities, name, id, host }, offer: { ...offer, provider: id, freeCores } });
  const [lan, submit, builderA, builderB] = ["d", "e", "1", "2"].map(c => `SHA256:${c.repeat(64)}`);
  const homes = {
    "/lab": [ready("mac-lan", lan, studio, 8), ready("builder-a", builderA, builders, 20)],
    "/ubuntu": [ready("mac-submit", submit, studio, 12), ready("ubuntu-main", providerId, builder, 96),
      { state: "unreachable", id: builderB, name: "builder-b", why: "connect ECONNREFUSED", lastSeen: 0 }],
  };
  const discover = async home => ({ enrollment: { fabricName: home.slice(1) }, refreshMs: 1, self: { id: providerId },
    registry: { list: () => homes[home], route: () => undefined, target: () => undefined } });
  const machines = fleetMachines(await fleetMembers([{ home: "/lab" }, { home: "/ubuntu" }], discover));
  assert.equal(machines.length, 5);
  const hosts = machineHosts(machines);
  // Five enrollments, four machines: the studio's two providers offer the same hardware.
  assert.deepEqual(hosts.map(host => host.providers), [[builderA], [builderB], [submit, lan], [providerId]]);
  assert.equal(hosts[2].host, studio);
  // A stopped provider states no host, so it stands alone under its ID.
  assert.equal(hosts[1].host, builderB);
  // A small second provider has more free cores than the busy main one, and says nothing about the machine's memory.
  const [main, small] = [submit, lan].map(id => machines.find(machine => machine.id === id));
  assert.deepEqual(machineHosts([{ ...small, maxGuestMemoryMiB: 1, freeCores: main.freeCores + 1 }, main])[0].providers, [submit, lan]);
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
