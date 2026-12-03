import { FabricUnavailableError } from "./errors.mjs";
import { needsNumaPlacement, placementCapability, placementCapacity } from "./policy.mjs";
import { minimumFabricMemoryMiB } from "./kernel-info.mjs";
import { pairLinks } from "./pair-links.mjs";

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const byOrigin = (a, b) => compare(a.origin, b.origin) || compare(a.name, b.name);
const byLink = (a, b) => b.rank - a.rank || b.capacity - a.capacity || byOrigin(a, b);
const positive = n => Number.isSafeInteger(n) && n > 0;

function httpOrigin(value) {
  if (typeof value !== "string" || !URL.canParse(value)) return;
  const url = new URL(value);
  if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password &&
      url.pathname === "/" && !url.search && !url.hash) return url.origin;
}

// Allocate one core to each member before distributing the rest in rounds.
// Find the last complete round without iterating once for every guest CPU.
function split(caps, total) {
  let low = 1, high = Math.min(total, caps.reduce((a, b) => Math.max(a, b), 1));
  while (low < high) {
    const mid = low + Math.ceil((high - low) / 2);
    if (caps.reduce((n, cap) => n + Math.min(mid, cap), 0) > total) high = mid - 1;
    else low = mid;
  }
  const grants = caps.map(cap => Math.min(cap, low));
  let remaining = total - grants.reduce((n, v) => n + v, 0);
  for (let i = 0; remaining && i < grants.length; i++) {
    if (caps[i] > grants[i]) { grants[i]++; remaining--; }
  }
  return grants;
}

// Reserve one CPU per requested member. When both RDMA and socket peers
// participate, fill the RDMA side before assigning extra CPUs across TCP.
function splitByLink(primary, peers, total) {
  const caps = [primary.capacity, ...peers.map(peer => peer.capacity)];
  const slow = peers.findIndex(peer => peer.rank === 1);
  if (slow <= 0) return split(caps, total);
  const boundary = 1 + slow, fast = caps.slice(0, boundary);
  const fastTotal = Math.min(fast.reduce((a, b) => a + b, 0), total - (caps.length - boundary));
  return [...split(fast, fastTotal), ...split(caps.slice(boundary), total - fastTotal)];
}

function legacyGroup(primary, edges, count, total) {
  const local = Math.min(primary.capacity, Math.ceil(total / (count + 1)));
  const remote = total - local;
  const floor = Math.floor(remote / count), larger = remote % count;
  const first = edges.filter(edge => edge.capacity > floor).slice(0, larger);
  const used = new Set(first);
  const rest = edges.filter(edge => edge.capacity >= floor && !used.has(edge)).slice(0, count - larger);
  if (first.length === larger && rest.length === count - larger) {
    return { peers: [...first, ...rest], grants: [local, ...first.map(() => floor + 1), ...rest.map(() => floor)] };
  }
}

// The largest capacities always provide a feasible starting set if one exists.
// Exchange spare capacity for better links without enumerating subsets.
function choosePeers(edges, count, required) {
  const selected = edges.slice().sort((a, b) => b.capacity - a.capacity || byLink(a, b)).slice(0, count);
  let spare = selected.reduce((n, p) => n + p.capacity, -required);
  if (spare < 0) return;
  const used = new Set(selected);
  for (const edge of edges) {
    if (used.has(edge)) continue;
    let replace = -1;
    for (const [i, peer] of selected.entries()) {
      if (peer.rank >= edge.rank || spare + edge.capacity < peer.capacity) continue;
      if (replace < 0 || peer.rank < selected[replace].rank ||
          (peer.rank === selected[replace].rank && peer.capacity < selected[replace].capacity)) replace = i;
    }
    if (replace < 0) continue;
    const previous = selected[replace];
    spare += edge.capacity - previous.capacity;
    used.delete(previous);
    used.add(edge);
    selected[replace] = edge;
  }
  return selected.sort(byLink);
}

export function selectProviders(offers, { cpus, memoryMiB, hosts = "auto", policy, reserve } = {}) {
  const presentCpus = cpus;
  if (reserve !== undefined) {
    if (!Array.isArray(reserve) || !reserve.length || reserve.some(r => !positive(r?.cpus) || typeof r.slot !== "string" || !r.slot.length || r.slot.length > 128) ||
        new Set(reserve.map(r => r.slot)).size !== reserve.length || !positive(cpus)) throw new RangeError("CPU reservations need distinct named slots and an explicit total CPU count");
    cpus -= reserve.reduce((sum, r) => sum + r.cpus, 0);
    if (cpus < 2 || hosts === 1) throw new RangeError("A reserved guest needs an initial primary and secondary CPU");
  }
  if (hosts !== "auto" && !positive(hosts)) throw new RangeError("hosts must be a positive integer or auto");
  if (cpus !== undefined && (!positive(cpus) || (hosts !== "auto" && cpus < hosts))) {
    throw new RangeError("Allow at least one vCPU per host");
  }
  if (memoryMiB !== undefined && (!positive(memoryMiB) || memoryMiB < 64)) throw new RangeError("Allow at least 64 MiB of guest RAM");
  const numa = needsNumaPlacement(policy, { hosts, cpus, memoryMiB });
  const online = new Map();
  const ordered = offers.filter(offer => offer?.advert?.api === 1 && positive(offer.advert.freeCores) &&
    positive(offer.advert.maxGuestMemoryMiB) && offer.advert.maxGuestMemoryMiB >= (memoryMiB ?? 64) &&
    (!numa || placementCapacity(offer.advert.kernel, memoryMiB, policy.placement) >= 2) && Array.isArray(offer.advert.roles)).map(offer => ({ ...offer, origin: httpOrigin(offer.origin) }))
    .filter(offer => offer.origin).sort(byOrigin);
  for (const offer of ordered) {
    if (online.has(offer.origin)) continue;
    const { advert } = offer;
    online.set(offer.origin, { offer, name: offer.name, origin: offer.origin, capacity: advert.freeCores,
      limit: Math.min(advert.kernel?.cpuLimit, advert.maxGuestCpus ?? advert.kernel?.cpuLimit) });
  }
  let best;
  function consider(primary, peers, grants) {
    const total = grants.reduce((n, v) => n + v, 0);
    const score = [grants.length, -total, peers.filter(p => p.rank === 1).length, peers.filter(p => p.rank === 2).length];
    const difference = best && score.map((n, i) => n - best.score[i]).find(n => n);
    if (best && !(difference < 0)) return;
    best = { score, result: [primary, ...peers].map((p, i) => ({ ...p.offer, cpus: grants[i] })) };
  }

  if (!numa && !reserve && (hosts === 1 || hosts === "auto")) {
    for (const primary of online.values()) {
      if (!primary.offer.advert.roles.includes("primary") || !positive(primary.limit)) continue;
      const local = Math.min(primary.capacity, primary.limit);
      if ((cpus ?? local) <= local) consider(primary, [], [cpus ?? local]);
    }
    if (best) return best.result;
  }

  const normalized = new Map();
  function trusted(member) {
    if (!member.trust) {
      const entries = member.offer.advert.trustedPeers;
      member.trust = new Set();
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (!normalized.has(entry)) normalized.set(entry, httpOrigin(entry));
        member.trust.add(normalized.get(entry));
      }
    }
    return member.trust;
  }

  for (const primary of online.values()) {
    const a = primary.offer.advert, limit = primary.limit;
    const guestMiB = memoryMiB ?? Math.min(2048, a.maxGuestMemoryMiB);
    const width = numa ? placementCapacity(a.kernel, guestMiB, policy.placement) - (reserve?.length ?? 0) : Infinity;
    if (width < (hosts === "auto" ? 2 : hosts)) continue;
    if ((reserve && (a.kernel?.cpuHotplug !== true || a.peerCpuGrants !== true || a.memberGroups !== true || presentCpus > limit)) || hosts === 1 || !a.roles.includes("primary") || !positive(limit) || (cpus !== undefined && cpus > limit) ||
        !a.kernel.digest || !Array.isArray(a.links) || !a.roles.includes("secondary") ||
        (policy?.compression === "lz4" && a.lz4 === false)) continue;
    const edges = [];
    for (const origin of trusted(primary)) {
      const secondary = online.get(origin);
      if (!secondary || secondary === primary || !trusted(secondary).has(primary.origin)) continue;
      const b = secondary.offer.advert;
      if (!b.roles.includes("secondary") || a.kernel.digest !== b.kernel?.digest ||
          b.maxGuestMemoryMiB < guestMiB ||
          (policy?.compression === "lz4" && b.lz4 === false) || !Array.isArray(b.links)) continue;
      const pair = pairLinks(a.links, b.links);
      if (pair) edges.push({ ...secondary, width: numa ? placementCapacity(b.kernel, guestMiB, policy.placement) - (reserve?.length ?? 0) : Infinity, rank: pair.local.kind === "tcp" ? 1 : pair.local.direct && pair.peer.direct ? 3 : 2 });
    }
    edges.sort(byLink);
    const capacities = edges.map(p => p.capacity).sort((a, b) => b - a);
    const maxPeers = Math.min(edges.length, (cpus ?? limit) - 1, width - 1, a.memberGroups === true ? Infinity : 1);
    let available = primary.capacity;
    for (let count = 1; count <= maxPeers; count++) {
      available += capacities[count - 1];
      if (hosts !== "auto" && count + 1 !== hosts) continue;
      if (best && count + 1 > best.score[0]) break;
      const eligible = numa ? edges.filter(edge => edge.width >= count + 1) : edges;
      if (eligible.length < count) continue;
      const eligibleCapacity = eligible.length === edges.length ? available : primary.capacity +
        eligible.map(p => p.capacity).sort((a, b) => b - a).slice(0, count).reduce((n, c) => n + c, 0);
      const total = cpus ?? Math.min(limit, eligibleCapacity);
      if (total > eligibleCapacity) continue;
      let peers, grants;
      if (cpus !== undefined && a.peerCpuGrants !== true) {
        const group = legacyGroup(primary, eligible, count, total);
        if (!group) continue;
        ({ peers, grants } = group);
      } else {
        peers = choosePeers(eligible, count, total - primary.capacity);
        if (!peers) continue;
        grants = splitByLink(primary, peers, total);
      }
      if ((numa || reserve) && a.kernel.memoryShape) {
        try { if (minimumFabricMemoryMiB(a.kernel.memoryShape, !numa ? [presentCpus] : [...grants, ...(reserve ?? []).map(r => r.cpus)]) > guestMiB) continue; }
        catch { continue; }
      }
      consider(primary, peers, grants);
      break;
    }
  }
  if (!best && numa) throw new FabricUnavailableError(placementCapability(policy.placement), "no eligible group offers the requested wasm32 placement kernel, CPUs, RAM and peer links");
  if (!best) throw new FabricUnavailableError("placement", "no available provider group satisfies the requested CPUs, guest RAM, and peer links");
  return best.result;
}
