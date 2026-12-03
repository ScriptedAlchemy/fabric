import assert from "node:assert/strict";
import test from "node:test";
import { selectProviders } from "../federation/fabric/select-providers.mjs";

function offer(name, capacity, n, extra = {}) {
  const origin = "https://" + name + ".example";
  return { name, origin, provider: { url: origin }, advert: { api: 1, roles: ["primary", "secondary"],
    peerCpuGrants: true, memberGroups: true, freeCores: capacity, maxGuestCpus: 128, maxGuestMemoryMiB: 2048,
    kernel: { digest: "one", cpuLimit: 128 }, trustedPeers: [], links: [
      { kind: "rdma", address: "10.0.0." + n, prefix: 24, direct: true },
      { kind: "tcp", address: "10.0.1." + n, prefix: 24, encryption: "required" },
    ], ...extra } };
}

function star(primary, ...peers) {
  primary.advert.trustedPeers = peers.map(p => p.origin);
  for (const peer of peers) peer.advert.trustedPeers = [primary.origin];
  return [primary, ...peers];
}

const shape = selection => selection.map(p => [p.name, p.cpus]);
const unavailable = error => error.name === "FabricUnavailableError" && error.capability === "placement";

test("auto prefers one online provider, uses advertised ceilings and ignores duplicate remote aliases", () => {
  const first = offer("first", 8, 1, { maxGuestCpus: 6 }), second = offer("second", 4, 2);
  const alias = { ...first, origin: "https://FIRST.example:443/", name: "z-alias" };
  const busy = offer("busy", 0, 3);
  const offers = [alias, busy, { name: "offline" }, { ...first, origin: "/relative" }, ...star(first, second)];
  assert.deepEqual(shape(selectProviders(offers)), [["first", 6]]);
  assert.deepEqual(shape(selectProviders(offers.reverse(), { cpus: 3 })), [["first", 3]]);
  assert.throws(() => selectProviders(offers, { hosts: 3 }), unavailable);
  assert.throws(() => selectProviders(offers, { cpus: 9, hosts: 1 }), unavailable);
});

test("auto selects a reciprocal star of any size with an explicit heterogeneous CPU grant per host", () => {
  const root = offer("root", 2, 10), leaves = [4, 3, 2, 1].map((n, i) => offer("leaf" + i, n, i + 1));
  const offers = star(root, ...leaves);
  assert.deepEqual(shape(selectProviders([...offers].reverse(), { cpus: 12 })), [
    ["root", 2], ["leaf0", 4], ["leaf1", 3], ["leaf2", 2], ["leaf3", 1],
  ]);
  assert.deepEqual(shape(selectProviders(offers, { hosts: 3, cpus: 9 })), [["root", 2], ["leaf0", 4], ["leaf1", 3]]);
  assert.deepEqual(shape(selectProviders(offers, { hosts: 4 })), [["root", 2], ["leaf0", 4], ["leaf1", 3], ["leaf2", 2]]);
  root.advert.maxGuestCpus = 8;
  const capped = selectProviders(offers, { hosts: 5 });
  assert.equal(capped.reduce((sum, p) => sum + p.cpus, 0), 8);
  assert(capped.every(p => p.cpus > 0 && p.cpus <= p.advert.freeCores));
  assert.throws(() => selectProviders(offers, { hosts: 4, cpus: 9 }), unavailable);
});

test("trust, subnet, digest, guest RAM, policy, and group admission constrain each star", () => {
  const a = offer("a", 4, 1), b = offer("b", 4, 2), c = offer("c", 3, 3);
  const offers = star(a, b, c);
  for (const patch of [
    { trustedPeers: [] }, { links: [{ kind: "tcp", address: "10.1.0.3", prefix: 24 }] },
    { kernel: { digest: "other", cpuLimit: 128 } }, { maxGuestMemoryMiB: 255 }, { roles: ["primary"] },
    { links: [null, { kind: "bogus", address: "junk", prefix: 0 }] }, { lz4: false },
  ]) {
    const invalid = { ...c, advert: { ...c.advert, ...patch } };
    assert.throws(() => selectProviders([a, b, invalid], { hosts: 3, cpus: 11, memoryMiB: 256, policy: { compression: "lz4" } }), unavailable);
  }
  c.advert.memberGroups = false;
  assert.equal(selectProviders(offers, { hosts: 3 }).length, 3);
  a.advert.memberGroups = false;
  assert.throws(() => selectProviders(offers, { hosts: 3 }), unavailable);
  assert.equal(selectProviders(offers, { hosts: 2 }).length, 2);
});

test("prefers usable RDMA, admits a necessary larger TCP peer, and keeps the usable cores when cpus is omitted", () => {
  const a = offer("a", 1, 1), tcp = offer("tcp", 9, 2), rdma = offer("rdma", 3, 3), direct = offer("direct", 2, 4);
  tcp.advert.links.shift();
  rdma.advert.links[0].direct = false;
  const offers = star(a, tcp, rdma, direct);
  for (const leaf of [tcp, rdma, direct]) leaf.advert.roles = ["secondary"];
  assert.deepEqual(shape(selectProviders(offers, { cpus: 5, hosts: 3 })), [["a", 1], ["direct", 2], ["rdma", 2]]);
  assert.deepEqual(shape(selectProviders(offers, { cpus: 12, hosts: 3 })), [["a", 1], ["direct", 2], ["tcp", 9]]);
  assert.deepEqual(shape(selectProviders(offers, { hosts: 3 })), [["a", 1], ["rdma", 3], ["tcp", 9]]);
  assert.deepEqual(shape(selectProviders(offers, { cpus: 5 })), [["a", 1], ["tcp", 4]]);
});

test("mixed links fill the RDMA side before assigning spare CPUs over TCP", () => {
  const a = offer("a", 20, 1), b = offer("b", 20, 2), mac = offer("mac", 20, 3);
  mac.advert.links.shift();
  const offers = star(a, b, mac);
  assert.deepEqual(shape(selectProviders(offers, { hosts: 3, cpus: 40 })), [["a", 20], ["b", 19], ["mac", 1]]);
  assert.deepEqual(shape(selectProviders(offers, { hosts: 3, cpus: 48 })), [["a", 20], ["b", 20], ["mac", 8]]);
  assert.deepEqual(shape(selectProviders(offers, { hosts: 3 })), [["a", 20], ["b", 20], ["mac", 20]]);
});

test("reproduces legacy implicit grants and tries another primary if that split cannot fit", () => {
  const a = offer("a", 10, 1, { peerCpuGrants: false }), b = offer("b", 2, 2, { peerCpuGrants: false });
  assert.deepEqual(shape(selectProviders(star(a, b), { hosts: 2, cpus: 12 })), [["b", 2], ["a", 10]]);
  const root = offer("root", 2, 4, { peerCpuGrants: false }), c = offer("c", 8, 3), d = offer("d", 7, 5);
  const offers = star(root, c, d);
  assert.deepEqual(shape(selectProviders(offers, { hosts: 3, cpus: 17 })), [["root", 2], ["c", 8], ["d", 7]]);
  c.advert.freeCores = 9;
  d.advert.freeCores = 6;
  assert.throws(() => selectProviders(offers, { hosts: 3, cpus: 17 }), unavailable);
  assert.deepEqual(shape(selectProviders(offers, { hosts: 3 })), [["root", 2], ["c", 9], ["d", 6]]);
});

test("placing a guest on one of many providers does not traverse any peer graph", () => {
  const providers = Array.from({ length: 1024 }, (_, i) => {
    const entry = offer("node-" + i, i === 991 ? 16 : 1, 1);
    Object.defineProperty(entry.advert, "trustedPeers", { get() { throw new Error("unnecessary link traversal"); } });
    return entry;
  });
  assert.deepEqual(shape(selectProviders(providers, { cpus: 12 })), [["node-991", 12]]);
});

test("learned placement respects each member's ABI width and the guest NUMA section count", () => {
  const hosts = Array.from({ length: 10 }, (_, i) => offer("host" + i, 2, i + 1));
  const offers = star(hosts[0], ...hosts.slice(1));
  const config = { hosts: 9, cpus: 9, memoryMiB: 192, policy: { placement: "learned" } };
  for (const item of offers) item.advert.kernel.learnedPlacement = true;
  assert.throws(() => selectProviders(offers, config), { capability: "learnedPlacement" });
  for (const item of offers) item.advert.kernel.maxPlacementMembers = 128;
  delete offers[1].advert.kernel.maxPlacementMembers;
  const selected = selectProviders(offers, config);
  assert.equal(selected.length, 9);
  offers[1].advert.freeCores = 128;
  assert.equal(selectProviders(offers, { ...config, cpus: undefined }).reduce((sum, p) => sum + p.cpus, 0), 18);
  assert.ok(selected.every(p => p.name !== offers[1].name));
  assert.throws(() => selectProviders(offers, { ...config, memoryMiB: 128 }), /16 MiB per NUMA member/);
  offers[0].advert.kernel.maxPlacementMembers = 8;
  assert.throws(() => selectProviders(offers, config), { capability: "learnedPlacement" });
});

test("NUMA placement accounts for kernel, initrd and vCPU allocations before reserving providers", () => {
  const offers = star(offer("primary", 4, 1), offer("secondary", 4, 2));
  for (const { advert } of offers) Object.assign(advert.kernel, { learnedPlacement: true,
    memoryShape: { sectionBytes: 16 * 2**20, lowReservedBytes: 69 * 2**20, initrdReservedBytes: 8 * 2**20, secondaryCpuBytes: 9 * 2**20 } });
  const options = { hosts: 2, cpus: 8, policy: { placement: "learned" } };
  assert.throws(() => selectProviders(offers, { ...options, memoryMiB: 167 }), { capability: "learnedPlacement" });
  assert.deepEqual(shape(selectProviders(offers, { ...options, memoryMiB: 168 })), [["primary", 4], ["secondary", 4]]);
});

test("an initial secondary with the matching kernel can lend boot CPUs to a reserved guest", () => {
  const [leader, leaf] = star(offer("leader", 2, 1), offer("initial", 1, 2));
  leader.advert.kernel.cpuHotplug = true;
  const reserve = [{ slot: "third", cpus: 1 }];
  assert.deepEqual(shape(selectProviders([leaf, leader], { cpus: 3, hosts: 2, reserve })), [["leader", 1], ["initial", 1]]);
  leader.advert.peerCpuGrants = "true";
  assert.throws(() => selectProviders([leaf, leader], { cpus: 3, hosts: 2, reserve }), unavailable);
});
