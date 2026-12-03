// Host half of the learned wake-up placement policy. The residency kernel
// decides each wake-up from 16 binary features and a weight table in guest
// memory (fabric-residency.patch, fabric_idle_cpu), then logs what the
// decision led to. This module trains those weights from the log and sets the
// decision threshold from the measured page wait.
import { crc32 } from "node:zlib";

export const featureNames = ["bias", "score1", "score2to3", "score4to7", "score8to15", "score16up", "ranOnFavouredNode",
  "previousCpuIdle", "syncWake", "currentCpuWake", "moved1", "moved2to3", "moved4up", "reserved13", "reserved14", "reserved15"];
const features = featureNames.length;
const fixedPoint = 256;
const ringRecords = 4096, ringBytes = 65536, headOffset = ringRecords * 8;
const redirectBit = 1 << 16, exploredBit = 1 << 17, outcomeBit = 1 << 18, nodeBit = 1 << 19, lapShift = 20, lapMask = 0x7ff, publishedBit = 0x80000000;
const maxWeight = 100, maxThreshold = 2;
const magic = 0x4c504b55, version = 1, stateBytes = 12 + 8 + features * 8 + 4;

// Before any outcome arrives the weights repeat the kernel's fixed rule:
// redirect a wake-up that is neither synchronous nor bound to the waker's CPU
// once the residency score reaches 4.
const prior = [-2, 0, 0.5, 3, 3.5, 4, 0, 0, -4, -4, 0, 0, 0, 0, 0, 0];

const tally = () => ({ redirect: { count: 0, good: 0 }, stay: { count: 0, good: 0 } });

export function createPlacement({ weights = prior, examples = 0, rate = 0.05, balanceWaitUs = 400 } = {}) {
  if (weights.length !== features || !Array.prototype.every.call(weights, Number.isFinite)) throw new RangeError(`Expected ${features} finite placement weights`);
  if (!(rate > 0) || !(balanceWaitUs > 0)) throw new RangeError("Expected a positive learning rate and balance wait");
  const w = Float64Array.from(weights);
  const outcomes = { greedy: tally(), explored: tally() };
  let displaced = 0;
  return {
    // One logistic step per record. The weights score "redirecting is right",
    // so a redirect that found its memory and a stay that did not both count
    // for it. A task that no longer runs where the decision put it says
    // nothing about that decision.
    observe(records) {
      for (const { node, target, features: x, action, explored, y } of records) {
        if (node !== target) { displaced++; continue; }
        const cell = outcomes[explored ? "explored" : "greedy"][action ? "redirect" : "stay"];
        cell.count++;
        cell.good += y;
        let z = 0;
        for (let i = 0; i < features; ++i) if (x >> i & 1) z += w[i];
        const step = rate * ((action ? y : 1 - y) - 1 / (1 + Math.exp(-z)));
        for (let i = 0; i < features; ++i) if (x >> i & 1) w[i] = Math.max(-maxWeight, Math.min(maxWeight, w[i] + step));
        examples++;
      }
    },
    weights: () => Array.from(w),
    quantized: () => Int16Array.from(w, v => Math.round(v * fixedPoint)),
    // With p the chance that redirecting is right, redirecting wrongly costs
    // one migration and staying wrongly costs page waits, so redirect when
    // p × meanWaitUs > (1 − p) × balanceWaitUs. In logits that is
    // z > ln(balanceWaitUs / meanWaitUs): slower pages lower the threshold.
    // Clamped to ±2 logits; 0 until a wait has been measured. Returned in Q8.
    threshold(meanWaitUs) {
      if (!Number.isFinite(meanWaitUs)) return 0;
      const logit = meanWaitUs > 0 ? Math.log(balanceWaitUs / meanWaitUs) : maxThreshold;
      return Math.round(Math.max(-maxThreshold, Math.min(maxThreshold, logit)) * fixedPoint);
    },
    state: () => ({ weights: Array.from(w), examples }),
    stats: () => ({ examples, displaced, ...structuredClone(outcomes) }),
  };
}

export function encodePlacement({ weights, examples }) {
  const bytes = Buffer.alloc(stateBytes);
  bytes.writeUInt32LE(magic, 0);
  bytes.writeUInt32LE(version, 4);
  bytes.writeUInt32LE(features, 8);
  bytes.writeDoubleLE(examples, 12);
  weights.forEach((value, i) => bytes.writeDoubleLE(value, 20 + 8 * i));
  bytes.writeUInt32LE(crc32(bytes.subarray(0, -4)), stateBytes - 4);
  return bytes;
}

export function decodePlacement(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12 || bytes.readUInt32LE(0) !== magic) throw new Error("Invalid placement state");
  if (bytes.readUInt32LE(4) !== version || bytes.readUInt32LE(8) !== features) throw new Error("Placement state has an unsupported version");
  if (bytes.length !== stateBytes || crc32(bytes.subarray(0, -4)) !== bytes.readUInt32LE(stateBytes - 4)) throw new Error("Placement state checksum mismatch");
  return { examples: bytes.readDoubleLE(12), weights: Array.from({ length: features }, (_, i) => bytes.readDoubleLE(20 + 8 * i)) };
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
      records.push({ node, target: word & nodeBit ? 1 : 0, features: word & 0xffff, action: word & redirectBit ? 1 : 0,
        explored: Boolean(word & exploredBit), y: word & outcomeBit ? 1 : 0, score: scores[slot * 2 + 1] });
    }
  });
  return { records, dropped };
}

// Writes only the words that differ, so an unchanged policy leaves the other
// host's copy of the page valid. Returns whether anything changed.
export function writePolicy(memory, address, { enabled, threshold, exploreShift, weights }) {
  const head = new Int32Array(memory.buffer, address, 3), table = new Int16Array(memory.buffer, address + 12, features);
  let changed = false;
  const put = (view, index, value) => {
    if (Atomics.load(view, index) === value) return;
    Atomics.store(view, index, value);
    changed = true;
  };
  for (let i = 0; i < features; ++i) put(table, i, weights[i]);
  put(head, 1, threshold);
  put(head, 2, exploreShift);
  put(head, 0, enabled ? 1 : 0);
  return changed;
}

// The training loop the primary runs on its residency timer.
export function placementLoop({ memory, policy, decisions, seed, exploreShift = 5 }) {
  const learner = createPlacement(seed ? decodePlacement(seed) : {});
  const addresses = [decisions, decisions + ringBytes], cursors = [0, 0], seen = new Map();
  let waitNs = 0, waited = 0, meanWaitUs, threshold = 0, dropped = 0;
  return {
    // One host's cumulative pager counters.
    wait(host, stats) {
      const before = seen.get(host) ?? { waitNs: 0, waited: 0 };
      waitNs += stats.waitNs - before.waitNs;
      waited += stats.waited - before.waited;
      seen.set(host, { waitNs: stats.waitNs, waited: stats.waited });
    },
    tick() {
      const batch = readDecisions(memory, addresses, cursors);
      dropped += batch.dropped;
      learner.observe(batch.records);
      if (waited > 0) {
        meanWaitUs = waitNs / waited / 1000;
        waitNs = waited = 0;
      }
      threshold = learner.threshold(meanWaitUs);
      writePolicy(memory, policy, { enabled: true, threshold, exploreShift, weights: learner.quantized() });
    },
    bytes: () => encodePlacement(learner.state()),
    stats: () => ({ ...learner.stats(), dropped, meanWaitUs, threshold, exploreShift, restored: Boolean(seed) }),
    weights: () => learner.weights(),
  };
}
