// Host half of cost-based wake-up placement. The residency kernel prices each
// eligible wake-up as staying on the CPU Linux chose against moving to an idle
// CPU of the cheapest other member (fabric-residency.patch, fabric_idle_cpu),
// then logs what the decision led to. This module supplies the prices,
// measures the page wait of each member and calibrates the decision per pair
// of members and stratum from the log.
import { crc32 } from "node:zlib";

// The original policy and decision ABI used an eight-member stride.
export const legacyPolicyStride = 8;
export const placementLayoutVersion = 2;
const wasm32NumaSections = 2 ** 32 / (16 * 1048576);
const ringRecords = 4096, ringBytes = 65536;
const stratumMask = 0x3f, memberMask = 0xf, fromShift = 8, toShift = 12, redirectBit = 1 << 16, exploredBit = 1 << 17, outcomeBit = 1 << 18, shadowBit = 1 << 19, lapShift = 20, lapMask = 0x7ff, publishedBit = 0x80000000;
const costMax = 1 << 28, hysteresis = 1 << 30, maxWaitUs = 0xffffff;
const gainSizes = [0, 64, 256, 1024, 4096, 16384];
export const strataCount = gainSizes.length * 2 * 4;
const headerWords = 7, cellsPerStratum = 8, cellsPerPair = strataCount * cellsPerStratum;
const coefficientNames = ["migrateCost", "faultWeight", "rqWeight", "margin", "dwellJiffies"];
const magic = 0x4c504b55, version = 3, legacyBytes = 12 + 8 + 16 * 8 + 4;
const pooledBytes = 12 + 8 + coefficientNames.length * 4 + cellsPerPair * 8 + 4;

// Uncalibrated starting prices in microseconds. At the 400 µs page wait the
// two-host runs measured they repeat the fixed rule and move at a score of 4.
//   faultWeight   one page wait per unit of score (Q8)
//   migrateCost   three such waits for the kernel state that follows a task
//   margin        staying must cost 300 µs more than moving
//   rqWeight      Linux's 0.7 ms base slice per task runnable on the chosen CPU
//   dwellJiffies  one 2 s residency sampling period at the guest's 100 Hz tick,
//                 so no task moves twice on the same evidence
export const defaultCoefficients = Object.freeze({ migrateCost: 1200, faultWeight: 256, rqWeight: 700, margin: 300, dwellJiffies: 200 });

// Decisions with a like price difference and situation. `gain` is the stay
// price less the move price and the margin, without the dwell penalty.
export function stratumOf(gain, busy, recent) {
  const size = Math.abs(gain);
  const bucket = size < 64 ? 0 : Math.min((31 - Math.clz32(size) >> 1) - 2, 5);
  return ((gain > 0 ? 6 : 0) + bucket) << 2 | (busy ? 2 : 0) | (recent ? 1 : 0);
}

export function describeStratum(stratum) {
  return { favours: stratum >= 24 ? "move" : "stay", gainFromUs: gainSizes[(stratum >> 2) % 6], busy: Boolean(stratum & 2), recent: Boolean(stratum & 1) };
}

// The page waits of running on member `node`, as fabric_page_cost() sums
// them: each other member's score times its measured wait to `node`. A member
// that holds some of the task's memory without a measured wait adds nothing
// and marks the result unknown.
function pageCost(policy, score, node) {
  let cost = 0, known = false, unknown = false;
  score.forEach((units, member) => {
    if (member === node || !units) return;
    const wait = policy.waitUs[member]?.[node] ?? 0;
    if (!wait) { unknown = true; return; }
    known = true;
    cost += Math.floor(Math.min(units, 4095) * Math.min(policy.faultWeight, 0xffff) * Math.min(wait, maxWaitUs) / 256);
  });
  return { cost: Math.min(cost, costMax), known, unknown };
}

// The kernel's decision for one wake-up, in the same integer arithmetic.
// `score` holds the task's residency score per member, `chosen` is the member
// of Linux's CPU, `idle` the members with an allowed, active, idle CPU (every
// other member when omitted), `runnable` the tasks on the chosen CPU's run
// queue and `sinceMove` the jiffies since the task's last priced move.
// Undefined means Linux's choice stands unpriced: no measured page wait in
// staying, or no other member that is idle and has every wait its price needs.
// A page wait never moves a task without a score, however long it is.
export function priceWake(policy, { score, chosen, idle, runnable = 0, sinceMove }) {
  const here = pageCost(policy, score, chosen);
  if (!here.known) return undefined;
  let target, pages = Infinity;
  for (let node = 0; node < score.length; ++node) {
    if (node === chosen || (idle && !idle.includes(node))) continue;
    const there = pageCost(policy, score, node);
    if (!there.unknown && there.cost < pages) [target, pages] = [node, there.cost];
  }
  if (target === undefined) return undefined;
  const recent = sinceMove !== undefined && sinceMove < policy.dwellJiffies;
  const stay = here.cost + Math.min(policy.rqWeight, 0xfffff) * Math.min(runnable, 255);
  const migrate = Math.min(policy.migrateCost, costMax), margin = Math.min(policy.margin, costMax);
  const gain = stay - pages - migrate - margin;
  const stratum = stratumOf(gain, runnable > 0, recent);
  const override = policy.override?.[(chosen * Math.sqrt(policy.override.length / strataCount) + target) * strataCount + stratum] ?? 0;
  return { stay, move: migrate + pages + (recent ? hysteresis : 0), target, stratum, held: !override && recent && gain > 0,
    action: (override ? override === 1 : gain > (recent ? hysteresis : 0)) ? "move" : "stay" };
}

function wilson(good, total, z) {
  const rate = good / total, spread = z * z / total;
  const half = z * Math.sqrt(rate * (1 - rate) / total + spread / (4 * total));
  return [(rate + spread / 2 - half) / (1 + spread), (rate + spread / 2 + half) / (1 + spread)];
}

// A stable identity per member, primary first, from host names. A name seen
// before gets "#2", "#3" in member order, so hosts that share a name (local
// trials) still key their calibration apart.
export function memberIdentities(hosts) {
  const seen = new Map();
  return hosts.map(host => {
    const n = (seen.get(host) ?? 0) + 1;
    seen.set(host, n);
    return n === 1 ? host : `${host}#${n}`;
  });
}

function checkIdentities(identities) {
  if (!Array.isArray(identities) || identities.length < 2 || identities.length > wasm32NumaSections ||
      !identities.every(id => typeof id === "string" && id.length > 0 && Buffer.byteLength(id) <= 0xffff) || new Set(identities).size !== identities.length) {
    throw new RangeError(`Expected 2 to ${wasm32NumaSections} distinct member identities`);
  }
}

// Outcome counts per (from member, to member) pair, stratum, action and
// whether the kernel explored. The outcome says whether the task's next
// residency sample put the largest share of its memory on the member it ran
// on. That is a proxy for locality, not the time the task stalled on pages.
// Pairs are keyed by member identity: restored pairs whose members are present
// take their current indices, the others are kept unused, and new pairs start
// empty. `pooled` holds version 2 counts, which both directions of a two-member
// layout share as they shared one table before.
export function createPlacement({ identities = ["primary", "secondary"], coefficients = defaultCoefficients, pairs = [], pooled, examples = 0, minSamples = 20, decay = 0.999, confidence = 1.96 } = {}) {
  checkIdentities(identities);
  for (const name of coefficientNames) {
    if (!Number.isInteger(coefficients[name]) || coefficients[name] < 0 || coefficients[name] > 0xffffffff) throw new RangeError(`Expected an unsigned 32-bit placement ${name}`);
  }
  if (!(minSamples > 0) || !(decay > 0 && decay <= 1) || !(confidence > 0)) throw new RangeError("Expected positive placement calibration settings");
  const counts = values => {
    if (values.length !== cellsPerPair || !Array.prototype.every.call(values, n => Number.isFinite(n) && n >= 0)) throw new RangeError(`Expected ${cellsPerPair} placement counts`);
    return Float64Array.from(values);
  };
  const members = identities.length, index = new Map(identities.map((id, i) => [id, i]));
  const tables = new Map();
  const kept = [];
  for (const pair of pairs) {
    const from = index.get(pair.from), to = index.get(pair.to), cells = counts(pair.counts);
    if (from === undefined || to === undefined || from === to) kept.push({ from: pair.from, to: pair.to, counts: cells });
    else if (cells.some(Boolean)) tables.set(from * members + to, cells);
  }
  if (pooled !== undefined) {
    const cells = counts(pooled);
    if (members === 2) { tables.set(1, Float64Array.from(cells)); tables.set(2, Float64Array.from(cells)); }
  }
  let displaced = 0;
  const cell = (stratum, action, explored) => stratum * cellsPerStratum + (action ? 4 : 0) + (explored ? 2 : 0);
  const pooledCounts = (cells, stratum, action) => {
    const greedy = cell(stratum, action, false), explored = cell(stratum, action, true);
    return [cells[greedy] + cells[explored], cells[greedy + 1] + cells[explored + 1]];
  };
  // An action overrides the prices for a pair in a stratum only when both
  // actions have at least minSamples outcomes there and the lower end of its
  // 95% Wilson interval lies above the upper end of the other action's.
  // 1 moves, 2 stays.
  function override(cells, stratum) {
    const [moveGood, moves] = pooledCounts(cells, stratum, 1), [stayGood, stays] = pooledCounts(cells, stratum, 0);
    if (moves < minSamples || stays < minSamples) return 0;
    const move = wilson(moveGood, moves, confidence), stay = wilson(stayGood, stays, confidence);
    return move[0] > stay[1] ? 1 : stay[0] > move[1] ? 2 : 0;
  }
  const rounded = (cells, i) => ({ good: Math.round(cells[i] * 1000) / 1000, total: Math.round(cells[i + 1] * 1000) / 1000 });
  const current = () => Array.from(tables, ([i, cells]) => ({ from: Math.floor(i / members), to: i % members, cells }));
  return {
    coefficients: { ...coefficients },
    // A task that no longer runs where the decision put it says nothing about
    // that decision.
    observe(records) {
      for (const { node, from, to, stratum, action, explored, y, shadow } of records) {
        if (shadow) continue;
        if (from >= members || to >= members || from === to || node !== (action ? to : from)) { displaced++; continue; }
        const key = from * members + to;
        const cells = tables.get(key) ?? new Float64Array(cellsPerPair);
        tables.set(key, cells);
        const i = cell(stratum, action, explored);
        cells[i] += y;
        cells[i + 1]++;
        examples++;
      }
    },
    // Once per training interval, so that old outcomes fade. Kept pairs of
    // absent members do not fade.
    decay() { for (const { cells } of current()) for (let i = 0; i < cells.length; ++i) cells[i] *= decay; },
    // The kernel's override[from][to][stratum].
    overrides(stride = Math.max(members, legacyPolicyStride), table = new Uint8Array(stride * stride * strataCount), publish) {
      for (const { from, to, cells } of current()) {
        const offset = (from * stride + to) * strataCount;
        for (let stratum = 0; stratum < strataCount; ++stratum) {
          const next = override(cells, stratum), index = offset + stratum;
          if (table[index] === next) continue;
          table[index] = next;
          publish?.(index, next);
        }
      }
      return table;
    },
    // Every pair and stratum that has outcomes, for reports.
    strata() {
      const rows = [];
      for (const { from, to, cells } of current()) {
        for (let stratum = 0; stratum < strataCount; ++stratum) {
          if (pooledCounts(cells, stratum, 0)[1] + pooledCounts(cells, stratum, 1)[1] === 0) continue;
          const side = action => ({ greedy: rounded(cells, cell(stratum, action, false)), explored: rounded(cells, cell(stratum, action, true)) });
          rows.push({ from: identities[from], to: identities[to], stratum, ...describeStratum(stratum), move: side(1), stay: side(0), override: ["prices", "move", "stay"][override(cells, stratum)] });
        }
      }
      return rows;
    },
    state: () => ({ coefficients: { ...coefficients }, examples,
      pairs: [...current().map(({ from, to, cells }) => ({ from: identities[from], to: identities[to], counts: Array.from(cells) })),
        ...kept.map(({ from, to, counts }) => ({ from, to, counts: Array.from(counts) }))] }),
    stats: () => ({ examples, displaced }),
  };
}

// Version 3: the coefficients, then each pair's counts under its two member
// identities.
export function encodePlacement({ coefficients, pairs, examples }) {
  const names = pairs.map(({ from, to }) => [Buffer.from(from), Buffer.from(to)]);
  const length = 44 + names.reduce((sum, [from, to]) => sum + 4 + from.length + to.length + cellsPerPair * 8, 0) + 4;
  const bytes = Buffer.alloc(length);
  bytes.writeUInt32LE(magic, 0);
  bytes.writeUInt32LE(version, 4);
  bytes.writeUInt32LE(strataCount, 8);
  bytes.writeDoubleLE(examples, 12);
  coefficientNames.forEach((name, i) => bytes.writeUInt32LE(coefficients[name], 20 + 4 * i));
  bytes.writeUInt32LE(pairs.length, 40);
  let offset = 44;
  pairs.forEach(({ counts }, i) => {
    for (const name of names[i]) {
      bytes.writeUInt16LE(name.length, offset);
      offset += 2 + name.copy(bytes, offset + 2);
    }
    counts.forEach(value => { bytes.writeDoubleLE(value, offset); offset += 8; });
  });
  bytes.writeUInt32LE(crc32(bytes.subarray(0, -4)), length - 4);
  return bytes;
}

// Version 1 held the weights of the earlier learned policy, which decodes to
// a state with nothing to restore. Version 2 held one table for both
// directions of a two-member layout, which decodes to `pooled`.
export function decodePlacement(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 16 || bytes.readUInt32LE(0) !== magic) throw new Error("Invalid placement state");
  const stored = bytes.readUInt32LE(4);
  if (!(stored === 1 && bytes.readUInt32LE(8) === 16) && (![2, 3].includes(stored) || bytes.readUInt32LE(8) !== strataCount)) throw new Error("Placement state has an unsupported version");
  const fixed = { 1: legacyBytes, 2: pooledBytes }[stored];
  if ((fixed !== undefined && bytes.length !== fixed) || crc32(bytes.subarray(0, -4)) !== bytes.readUInt32LE(bytes.length - 4)) throw new Error("Placement state checksum mismatch");
  if (stored === 1) return {};
  const coefficients = Object.fromEntries(coefficientNames.map((name, i) => [name, bytes.readUInt32LE(20 + 4 * i)]));
  const readCounts = offset => Array.from({ length: cellsPerPair }, (_, i) => bytes.readDoubleLE(offset + 8 * i));
  if (stored === 2) return { coefficients, pooled: readCounts(40), examples: bytes.readDoubleLE(12) };
  const pairs = [], end = bytes.length - 4;
  let offset = 44;
  const take = size => {
    if (offset + size > end) throw new Error("Invalid placement state");
    offset += size;
    return offset - size;
  };
  if (bytes.length < 48) throw new Error("Invalid placement state");
  for (let n = bytes.readUInt32LE(40); n > 0; --n) {
    const [from, to] = [0, 1].map(() => { const size = bytes.readUInt16LE(take(2)); return bytes.toString("utf8", take(size), offset); });
    pairs.push({ from, to, counts: readCounts(take(cellsPerPair * 8)) });
  }
  if (offset !== end) throw new Error("Invalid placement state");
  return { coefficients, pairs, examples: bytes.readDoubleLE(12) };
}

// New outcome records of every member's ring since `cursors`, which advance.
// A writer claims a slot by advancing head before it fills it. A record counts
// once it carries the published bit and its lap tag matches its index; a
// claimed slot is zero on the first lap, so the tag alone would not tell. A
// reader more than one ring behind skips to the oldest record still there.
// `node` is the member whose ring holds the record: where the task ran.
export function readDecisions(memory, addresses, cursors, wide = false) {
  const recordWords = wide ? 3 : 2;
  const records = [];
  let dropped = 0;
  addresses.forEach((address, node) => {
    const words = new Uint32Array(memory.buffer, address, ringBytes / 4), scores = new Int32Array(memory.buffer, address, ringRecords * recordWords);
    const head = Atomics.load(words, ringRecords * recordWords);
    const behind = (head - cursors[node]) >>> 0;
    if (behind > ringRecords) {
      dropped += behind - ringRecords;
      cursors[node] = (head - ringRecords) >>> 0;
    }
    for (; cursors[node] !== head; cursors[node] = (cursors[node] + 1) >>> 0) {
      const slot = cursors[node] % ringRecords;
      const word = Atomics.load(words, slot * recordWords);
      if (!(word & publishedBit) || (word >>> lapShift & lapMask) !== (Math.floor(cursors[node] / ringRecords) & lapMask)) break;
      const pair = wide ? Atomics.load(words, slot * recordWords + 2) : 0;
      if (wide && (word & shadowBit)) {
        const sample = Atomics.load(words, slot * recordWords + 1);
        records.push({ shadow: true, linuxCpu: pair >>> 16, recommendedCpu: pair & 65535, sampledCpu: sample >>> 16,
          node, source: word & (1 << 6) ? "held-stack" : "sched-class", score: sample << 16 >> 16, explored: Boolean(word & exploredBit), y: word & outcomeBit ? 1 : 0 });
        continue;
      }
      records.push({ node, from: wide ? pair >>> 16 : word >>> fromShift & memberMask, to: wide ? pair & 65535 : word >>> toShift & memberMask, stratum: word & stratumMask,
        action: word & redirectBit ? 1 : 0, explored: Boolean(word & exploredBit), y: word & outcomeBit ? 1 : 0, score: scores[slot * recordWords + 1] });
    }
  });
  return { records, dropped };
}

// struct kw_fabric_policy. `waitUs` may cover fewer members than the kernel;
// the rest stay unknown. Writes only the words that differ, so an unchanged
// policy leaves other hosts' copies of the page valid. Returns whether
// anything changed.
export function writePolicy(memory, address, { enabled, shadowOnly = false, exploreShift, migrateCost, faultWeight, rqWeight, margin, dwellJiffies, waitUs, override }) {
  const stride = Math.sqrt(override.length / strataCount), offset = headerWords + stride * stride;
  const words = new Uint32Array(memory.buffer, address, offset), table = new Uint8Array(memory.buffer, address + offset * 4, override.length);
  let changed = false;
  const put = (view, index, value) => {
    if (Atomics.load(view, index) === value) return;
    Atomics.store(view, index, value);
    changed = true;
  };
  [exploreShift, migrateCost, faultWeight, rqWeight, margin, dwellJiffies].forEach((value, i) => put(words, i + 1, value));
  for (let from = 0; from < stride; ++from) for (let to = 0; to < stride; ++to) {
    put(words, headerWords + from * stride + to, waitUs[from]?.[to] ?? 0);
  }
  for (let i = 0; i < table.length; ++i) put(table, i, override[i]);
  put(words, 0, enabled ? (shadowOnly ? 2 : 1) : 0);
  return changed;
}

// struct kw_fabric_spill_cost, which a kernel that weighs what spreading costs
// exports. The primary writes how long each member's CPUs have waited for
// memory from another member; the kernel sets that against the CPU time the
// other members added (kw_spill_check in kernel/sched/core.c). A value that
// has not changed is not written, so an idle guest's members keep their
// copies of the page. Returns undefined for a kernel without it.
export function spillCost(memory, exports) {
  if (!exports.kw_fabric_spill_cost) return;
  const address = Number(exports.kw_fabric_spill_cost.value);
  const [version, members] = new Uint32Array(memory.buffer, address, 2);
  if (version !== 1 || address % 65536) throw new Error("Unsupported fabric spill-cost layout");
  const waits = new BigUint64Array(memory.buffer, address + 8, members);
  return {
    wait(member, waitNs) {
      const value = BigInt(Math.round(waitNs));
      if (member < members && Atomics.load(waits, member) !== value) Atomics.store(waits, member, value);
    },
  };
}

// The calibration loop the primary runs on its residency timer, for the
// members named by `identities`, primary first.
export function placementLoop({ memory, policy, decisions, seed, identities, wide = false, shadowOnly = false, exploreShift = 5 }) {
  const restored = seed ? decodePlacement(seed) : {};
  let calibration = createPlacement({ ...restored, identities });
  const members = identities.length;
  if (shadowOnly && !wide) throw new Error("Shadow placement requires wide decision records");
  const addresses = Array.from({ length: members }, (_, node) => decisions + node * ringBytes);
  // A restored ring can contain complete comparisons and unfinished slots from the old host.
  const cursors = addresses.map(address => shadowOnly ? Atomics.load(new Uint32Array(memory.buffer, address + ringRecords * 3 * 4, 1), 0) : 0);
  const seen = new Map();
  // [data member][faulting member], 0 unknown. A member's pager measures its
  // own faults, wherever the page was, so its mean prices data on every other
  // member when that member faults.
  const waitUs = Array.from({ length: members }, () => new Array(members).fill(0));
  const stride = wide ? members : legacyPolicyStride;
  const priceWords = new Uint32Array(memory.buffer, policy + headerWords * 4, stride * stride);
  const guestOverrides = new Uint8Array(memory.buffer, priceWords.byteOffset + priceWords.byteLength, stride * stride * strataCount);
  const shadow = new Uint8Array(guestOverrides.length), changedWaits = new Set();
  const comparison = { sampled: 0, exploredSamples: 0, disagreements: 0, disagreementsRanOnLinuxCpu: 0, disagreementsRanOnRecommendedCpu: 0 };
  let published = false;
  const outcomeScores = identities.map(() => ({ samples: 0, sum: 0 }));
  let dropped = 0;
  return {
    bind(member, name) {
      const previous = identities[member];
      if (previous === name) return;
      const next = identities.with(member, name);
      calibration = createPlacement({ ...calibration.state(), identities: next });
      identities = next;
      seen.delete(member);
      for (const row of waitUs) row[member] = 0;
      outcomeScores[member] = { samples: 0, sum: 0 };
      shadow.fill(0);
      published = false;
    },
    // One member's cumulative pager counters. An interval without a wait keeps
    // the last mean.
    wait(member, stats) {
      const before = seen.get(member) ?? { waitNs: 0, waited: 0 };
      const waited = stats.waited - before.waited;
      if (waited > 0) {
        const mean = Math.max(1, Math.min(maxWaitUs, Math.round((stats.waitNs - before.waitNs) / waited / 1000)));
        if (waitUs[(member + 1) % members][member] !== mean) {
          for (let data = 0; data < members; ++data) if (data !== member) waitUs[data][member] = mean;
          changedWaits.add(member);
        }
      }
      seen.set(member, { waitNs: stats.waitNs, waited: stats.waited });
    },
    tick() {
      const batch = readDecisions(memory, addresses, cursors, wide);
      dropped += batch.dropped;
      if (!shadowOnly) {
        calibration.decay();
        calibration.observe(batch.records);
      }
      for (const record of batch.records) {
        if (Boolean(record.shadow) !== shadowOnly) continue;
        const { node, score } = record;
        if (record.shadow) {
          comparison.sampled++;
          if (record.explored) comparison.exploredSamples++;
          if (record.linuxCpu !== record.recommendedCpu) {
            comparison.disagreements++;
            if (record.sampledCpu === record.linuxCpu) comparison.disagreementsRanOnLinuxCpu++;
            if (record.sampledCpu === record.recommendedCpu) comparison.disagreementsRanOnRecommendedCpu++;
            comparison.lastDisagreement = record;
          }
        }
        outcomeScores[node].samples++;
        outcomeScores[node].sum += score;
      }
      if (!published) {
        // A resumed guest can contain prices and overrides from another host.
        writePolicy(memory, policy, { enabled: true, shadowOnly, exploreShift, ...calibration.coefficients, waitUs, override: calibration.overrides(stride, shadow) });
        published = true;
      } else {
        for (const to of changedWaits) for (let from = 0; from < members; ++from) {
          if (from !== to) Atomics.store(priceWords, from * stride + to, waitUs[from][to]);
        }
        if (!shadowOnly) calibration.overrides(stride, shadow, (index, value) => Atomics.store(guestOverrides, index, value));
      }
      changedWaits.clear();
    },
    bytes: () => shadowOnly ? seed : encodePlacement(calibration.state()),
    // waitUs[f] is the mean wait of member f's faults, 0 before one is measured.
    stats: () => ({ ...calibration.stats(), dropped, ...(shadowOnly && { shadow: { ...comparison } }), outcomeScores: outcomeScores.map(row => ({ ...row })), members: identities, waitUs: waitUs.map((_, f) => waitUs[(f + 1) % members][f]),
      coefficients: calibration.coefficients, exploreShift, restored: Boolean(restored.pairs?.length || restored.pooled) }),
    strata: () => calibration.strata(),
  };
}

export function placementLayout(memory, exports, members, shadowOnly = false) {
  const view = new DataView(memory.buffer);
  if (shadowOnly && (!exports.kw_fabric_layout || !exports.kw_fabric_shadow_abi ||
      view.getUint32(Number(exports.kw_fabric_shadow_abi.value), true) !== 1)) throw new Error("Unsupported shadow placement ABI");
  const capacity = view.getUint32(Number(exports.kw_fabric_members.value), true);
  if (members > capacity) throw new RangeError(`The guest kernel supports ${capacity} fabric members; this layout needs ${members}`);
  if (!exports.kw_fabric_layout) {
    if (capacity !== legacyPolicyStride) throw new Error("Unsupported fabric placement layout");
    return { policy: Number(exports.kw_fabric_policy.value), decisions: Number(exports.kw_fabric_decisions.value), wide: false };
  }
  const offset = Number(exports.kw_fabric_layout.value);
  const [version, stride, policy, decisions] = new Uint32Array(memory.buffer, offset, 4);
  if (version !== placementLayoutVersion || stride !== members || !policy || !decisions || policy % 65536 || decisions % 65536 ||
      policy + headerWords * 4 + stride * stride * (4 + strataCount) > memory.buffer.byteLength ||
      decisions + stride * ringBytes > memory.buffer.byteLength) throw new Error("Invalid runtime fabric placement layout");
  return { policy, decisions, wide: true };
}
