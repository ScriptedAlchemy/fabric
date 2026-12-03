// Host half of cost-based wake-up placement. The residency kernel prices each
// eligible wake-up as staying on the CPU Linux chose against moving to an idle
// CPU on the node that owns the task's memory (fabric-residency.patch,
// fabric_idle_cpu), then logs what the decision led to. This module supplies
// the prices, measures the page wait in each direction and calibrates the
// decision per stratum from the log.
import { crc32 } from "node:zlib";

const ringRecords = 4096, ringBytes = 65536, headOffset = ringRecords * 8;
const stratumMask = 0x3f, redirectBit = 1 << 16, exploredBit = 1 << 17, outcomeBit = 1 << 18, nodeBit = 1 << 19, lapShift = 20, lapMask = 0x7ff, publishedBit = 0x80000000;
const costMax = 1 << 28, hysteresis = 1 << 30, maxWaitUs = 0xffffff;
const gainSizes = [0, 64, 256, 1024, 4096, 16384];
export const strataCount = gainSizes.length * 2 * 4;
const policyWords = 11, cellsPerStratum = 8;
const coefficientNames = ["migrateCost", "faultWeight", "rqWeight", "margin", "dwellJiffies"];
const magic = 0x4c504b55, version = 2, legacyBytes = 12 + 8 + 16 * 8 + 4;
const stateBytes = 12 + 8 + coefficientNames.length * 4 + strataCount * cellsPerStratum * 8 + 4;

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

// The kernel's decision for one wake-up, in the same integer arithmetic.
// `score` is the task's residency score (positive favours node 1),
// `chosenNode` the node of Linux's CPU, `runnable` the tasks on that CPU's run
// queue and `sinceMove` the jiffies since the task's last priced move.
// Undefined means Linux's choice stands unpriced: no score, memory already on
// the chosen node, or no measured wait for that direction. A page wait never
// moves a task without a score, however long it is.
export function priceWake(policy, { score, chosenNode, runnable = 0, sinceMove }) {
  const node = score > 0 ? 1 : 0;
  if (!score || chosenNode === node) return undefined;
  const wait = policy.waitUs[node][chosenNode];
  if (!wait) return undefined;
  const recent = sinceMove !== undefined && sinceMove < policy.dwellJiffies;
  const faults = Math.floor(Math.min(Math.abs(score), 4095) * Math.min(policy.faultWeight, 0xffff) * Math.min(wait, maxWaitUs) / 256);
  const stay = Math.min(faults, costMax) + Math.min(policy.rqWeight, 0xfffff) * Math.min(runnable, 255);
  const migrate = Math.min(policy.migrateCost, costMax), margin = Math.min(policy.margin, costMax);
  const move = migrate + (recent ? hysteresis : 0);
  const gain = stay - migrate - margin;
  const stratum = stratumOf(gain, runnable > 0, recent);
  const override = policy.override?.[stratum] ?? 0;
  return { stay, move, stratum, held: !override && recent && gain > 0,
    action: (override ? override === 1 : stay > move + margin) ? "move" : "stay" };
}

function wilson(good, total, z) {
  const rate = good / total, spread = z * z / total;
  const half = z * Math.sqrt(rate * (1 - rate) / total + spread / (4 * total));
  return [(rate + spread / 2 - half) / (1 + spread), (rate + spread / 2 + half) / (1 + spread)];
}

// Outcome counts per stratum, action and whether the kernel explored. The
// outcome says whether the task's next residency sample favoured the node it
// ran on. That is a proxy for locality, not the time the task stalled on pages.
export function createPlacement({ coefficients = defaultCoefficients, counts, examples = 0, minSamples = 20, decay = 0.999, confidence = 1.96 } = {}) {
  for (const name of coefficientNames) {
    if (!Number.isInteger(coefficients[name]) || coefficients[name] < 0 || coefficients[name] > 0xffffffff) throw new RangeError(`Expected an unsigned 32-bit placement ${name}`);
  }
  const cells = new Float64Array(strataCount * cellsPerStratum);
  if (counts !== undefined) {
    if (counts.length !== cells.length || !Array.prototype.every.call(counts, n => Number.isFinite(n) && n >= 0)) throw new RangeError(`Expected ${cells.length} placement counts`);
    cells.set(counts);
  }
  if (!(minSamples > 0) || !(decay > 0 && decay <= 1) || !(confidence > 0)) throw new RangeError("Expected positive placement calibration settings");
  let displaced = 0;
  const cell = (stratum, action, explored) => stratum * cellsPerStratum + (action ? 4 : 0) + (explored ? 2 : 0);
  const pooled = (stratum, action) => {
    const greedy = cell(stratum, action, false), explored = cell(stratum, action, true);
    return [cells[greedy] + cells[explored], cells[greedy + 1] + cells[explored + 1]];
  };
  // An action overrides the prices in a stratum only when both actions have at
  // least minSamples outcomes there and the lower end of its 95% Wilson
  // interval lies above the upper end of the other action's. 1 moves, 2 stays.
  function override(stratum) {
    const [moveGood, moves] = pooled(stratum, 1), [stayGood, stays] = pooled(stratum, 0);
    if (moves < minSamples || stays < minSamples) return 0;
    const move = wilson(moveGood, moves, confidence), stay = wilson(stayGood, stays, confidence);
    return move[0] > stay[1] ? 1 : stay[0] > move[1] ? 2 : 0;
  }
  const rounded = index => ({ good: Math.round(cells[index] * 1000) / 1000, total: Math.round(cells[index + 1] * 1000) / 1000 });
  return {
    coefficients: { ...coefficients },
    // A task that no longer runs where the decision put it says nothing about
    // that decision.
    observe(records) {
      for (const { node, target, stratum, action, explored, y } of records) {
        if (node !== target) { displaced++; continue; }
        const index = cell(stratum, action, explored);
        cells[index] += y;
        cells[index + 1]++;
        examples++;
      }
    },
    // Once per training interval, so that old outcomes fade.
    decay() { for (let i = 0; i < cells.length; ++i) cells[i] *= decay; },
    overrides: () => Uint8Array.from({ length: strataCount }, (_, stratum) => override(stratum)),
    // Every stratum that has outcomes, for reports.
    strata() {
      const rows = [];
      for (let stratum = 0; stratum < strataCount; ++stratum) {
        if (pooled(stratum, 0)[1] + pooled(stratum, 1)[1] === 0) continue;
        const side = action => ({ greedy: rounded(cell(stratum, action, false)), explored: rounded(cell(stratum, action, true)) });
        rows.push({ stratum, ...describeStratum(stratum), move: side(1), stay: side(0), override: ["prices", "move", "stay"][override(stratum)] });
      }
      return rows;
    },
    state: () => ({ coefficients: { ...coefficients }, counts: Array.from(cells), examples }),
    stats: () => ({ examples, displaced }),
  };
}

export function encodePlacement({ coefficients, counts, examples }) {
  const bytes = Buffer.alloc(stateBytes);
  bytes.writeUInt32LE(magic, 0);
  bytes.writeUInt32LE(version, 4);
  bytes.writeUInt32LE(strataCount, 8);
  bytes.writeDoubleLE(examples, 12);
  coefficientNames.forEach((name, i) => bytes.writeUInt32LE(coefficients[name], 20 + 4 * i));
  counts.forEach((value, i) => bytes.writeDoubleLE(value, 40 + 8 * i));
  bytes.writeUInt32LE(crc32(bytes.subarray(0, -4)), stateBytes - 4);
  return bytes;
}

// Version 1 held the weights of the earlier learned policy. Such a row still
// decodes, to a state with nothing to restore.
export function decodePlacement(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12 || bytes.readUInt32LE(0) !== magic) throw new Error("Invalid placement state");
  const stored = bytes.readUInt32LE(4), legacy = stored === 1 && bytes.readUInt32LE(8) === 16;
  if (!legacy && (stored !== version || bytes.readUInt32LE(8) !== strataCount)) throw new Error("Placement state has an unsupported version");
  const length = legacy ? legacyBytes : stateBytes;
  if (bytes.length !== length || crc32(bytes.subarray(0, -4)) !== bytes.readUInt32LE(length - 4)) throw new Error("Placement state checksum mismatch");
  if (legacy) return {};
  return { coefficients: Object.fromEntries(coefficientNames.map((name, i) => [name, bytes.readUInt32LE(20 + 4 * i)])),
    counts: Array.from({ length: strataCount * cellsPerStratum }, (_, i) => bytes.readDoubleLE(40 + 8 * i)), examples: bytes.readDoubleLE(12) };
}

// New outcome records of both nodes' rings since `cursors`, which advance.
// A writer claims a slot by advancing head before it fills it. A record counts
// once it carries the published bit and its lap tag matches its index; a
// claimed slot is zero on the first lap, so the tag alone would not tell. A reader more than one ring
// behind skips to the oldest record still there.
export function readDecisions(memory, addresses, cursors) {
  const records = [];
  let dropped = 0;
  addresses.forEach((address, node) => {
    const words = new Uint32Array(memory.buffer, address, ringBytes / 4), scores = new Int32Array(memory.buffer, address, ringRecords * 2);
    const head = Atomics.load(words, headOffset / 4);
    const behind = (head - cursors[node]) >>> 0;
    if (behind > ringRecords) {
      dropped += behind - ringRecords;
      cursors[node] = (head - ringRecords) >>> 0;
    }
    for (; cursors[node] !== head; cursors[node] = (cursors[node] + 1) >>> 0) {
      const slot = cursors[node] % ringRecords;
      const word = Atomics.load(words, slot * 2);
      if (!(word & publishedBit) || (word >>> lapShift & lapMask) !== (Math.floor(cursors[node] / ringRecords) & lapMask)) break;
      records.push({ node, target: word & nodeBit ? 1 : 0, stratum: word & stratumMask, action: word & redirectBit ? 1 : 0,
        explored: Boolean(word & exploredBit), y: word & outcomeBit ? 1 : 0, score: scores[slot * 2 + 1] });
    }
  });
  return { records, dropped };
}

// struct kw_fabric_policy. Writes only the words that differ, so an unchanged
// policy leaves the other host's copy of the page valid. Returns whether
// anything changed.
export function writePolicy(memory, address, { enabled, exploreShift, migrateCost, faultWeight, rqWeight, margin, dwellJiffies, waitUs, override }) {
  const words = new Uint32Array(memory.buffer, address, policyWords), table = new Uint8Array(memory.buffer, address + policyWords * 4, strataCount);
  let changed = false;
  const put = (view, index, value) => {
    if (Atomics.load(view, index) === value) return;
    Atomics.store(view, index, value);
    changed = true;
  };
  [exploreShift, migrateCost, faultWeight, rqWeight, margin, dwellJiffies, ...waitUs.flat()].forEach((value, i) => put(words, i + 1, value));
  for (let i = 0; i < strataCount; ++i) put(table, i, override[i]);
  put(words, 0, enabled ? 1 : 0);
  return changed;
}

// The calibration loop the primary runs on its residency timer.
export function placementLoop({ memory, policy, decisions, seed, exploreShift = 5 }) {
  const restored = seed ? decodePlacement(seed) : {};
  const calibration = createPlacement(restored);
  const addresses = [decisions, decisions + ringBytes], cursors = [0, 0], seen = new Map();
  // [data node][faulting node]. The primary runs node 0, so its waits price
  // data on node 1, and the secondary's price data on node 0. 0 is unknown.
  const waitUs = [[0, 0], [0, 0]];
  const faultingNode = { primary: 0, secondary: 1 };
  let dropped = 0;
  return {
    // One host's cumulative pager counters. An interval without a wait keeps
    // the last mean.
    wait(host, stats) {
      const before = seen.get(host) ?? { waitNs: 0, waited: 0 }, node = faultingNode[host];
      const waited = stats.waited - before.waited;
      if (waited > 0) waitUs[1 - node][node] = Math.max(1, Math.min(maxWaitUs, Math.round((stats.waitNs - before.waitNs) / waited / 1000)));
      seen.set(host, { waitNs: stats.waitNs, waited: stats.waited });
    },
    tick() {
      const batch = readDecisions(memory, addresses, cursors);
      dropped += batch.dropped;
      calibration.decay();
      calibration.observe(batch.records);
      writePolicy(memory, policy, { enabled: true, exploreShift, ...calibration.coefficients, waitUs, override: calibration.overrides() });
    },
    bytes: () => encodePlacement(calibration.state()),
    // waitUs names the host whose faults waited.
    stats: () => ({ ...calibration.stats(), dropped, waitUs: { primary: waitUs[1][0], secondary: waitUs[0][1] },
      coefficients: calibration.coefficients, exploreShift, restored: Boolean(restored.counts) }),
    strata: () => calibration.strata(),
  };
}
