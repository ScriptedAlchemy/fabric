import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { crc32 } from "node:zlib";
import { createPlacement, decodePlacement, encodePlacement, placementLoop, readDecisions, writePolicy } from "../federation/fabric/placement.mjs";
import { openPageModel } from "../federation/page-model.mjs";

const record = (features, action, y, extra = {}) => ({ node: action, target: action, features, action, explored: false, y, score: 0, ...extra });
const logit = (weights, features) => weights.reduce((sum, w, i) => sum + (features >> i & 1 ? w : 0), 0);

test("outcomes move the weights toward the action that found the task's memory", () => {
  const strong = 0b100001, weak = 0b000011, zero = new Array(16).fill(0);
  const learner = createPlacement({ weights: zero, rate: 0.1 });
  for (let i = 0; i < 400; ++i) {
    learner.observe([record(strong, 1, 1), record(strong, 0, 0), record(weak, 1, 0), record(weak, 0, 1, { explored: true })]);
  }
  const weights = learner.weights();
  assert.ok(logit(weights, strong) > 1, "redirecting paid off for the strong signal");
  assert.ok(logit(weights, weak) < -1, "staying paid off for the weak signal");
  assert.equal(weights[7], 0, "a feature no record carried keeps its weight");
  assert.deepEqual(learner.stats(), { examples: 1600, displaced: 0,
    greedy: { redirect: { count: 800, good: 400 }, stay: { count: 400, good: 0 } },
    explored: { redirect: { count: 0, good: 0 }, stay: { count: 400, good: 400 } } });

  const before = learner.weights();
  learner.observe([record(strong, 1, 0, { node: 0 })]);
  assert.deepEqual(learner.weights(), before, "a task that left its chosen node teaches nothing");
  assert.equal(learner.stats().displaced, 1);
  assert.throws(() => createPlacement({ weights: [1, 2] }), /16 finite placement weights/);
});

test("an untrained policy repeats the fixed residency rule", () => {
  const untrained = createPlacement().weights();
  const scoreBucket = score => 2 << Math.min(31 - Math.clz32(score), 4);
  for (let score = 1; score <= 40; ++score) {
    assert.equal(logit(untrained, 1 | scoreBucket(score)) > 0, score >= 4, `score ${score}`);
    assert.ok(logit(untrained, 1 | scoreBucket(score) | 1 << 8) <= 0, "synchronous wake-ups stay");
    assert.ok(logit(untrained, 1 | scoreBucket(score) | 1 << 9) <= 0, "wake-ups bound to the waker's CPU stay");
  }
});

test("quantized weights round-trip through the kernel's Q8 table", () => {
  const weights = [0.5, -1.25, 3, -100, 100, 0.00390625, ...new Array(10).fill(0)];
  const quantized = createPlacement({ weights }).quantized();
  assert.ok(quantized instanceof Int16Array);
  assert.deepEqual(Array.from(quantized, v => v / 256), weights);
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true });
  assert.equal(writePolicy(memory, 65536, { enabled: true, threshold: -77, exploreShift: 5, weights: quantized }), true);
  assert.equal(writePolicy(memory, 65536, { enabled: true, threshold: -77, exploreShift: 5, weights: quantized }), false);
  const view = new DataView(memory.buffer, 65536);
  assert.deepEqual([view.getUint32(0, true), view.getInt32(4, true), view.getUint32(8, true)], [1, -77, 5]);
  assert.deepEqual(Array.from({ length: 16 }, (_, i) => view.getInt16(12 + 2 * i, true)), Array.from(quantized));
});

test("the threshold falls as page waits rise and stays within its clamp", () => {
  const learner = createPlacement();
  const waits = [0, 1, 20, 100, 400, 1000, 5000, 1e6, 1e12];
  const thresholds = waits.map(wait => learner.threshold(wait));
  for (let i = 1; i < thresholds.length; ++i) assert.ok(thresholds[i] <= thresholds[i - 1], `${waits[i]} µs`);
  assert.ok(thresholds[3] > thresholds[5], "strictly lower between 100 µs and 1 ms");
  assert.equal(thresholds[0], 512);
  assert.equal(thresholds.at(-1), -512);
  assert.equal(learner.threshold(400), 0, "the balance wait is neutral");
  assert.equal(learner.threshold(undefined), 0, "no measurement is neutral");
  assert.equal(createPlacement({ balanceWaitUs: 1000 }).threshold(1000), 0);
});

// What kw_fabric_outcome() writes: the record, then a head that already counts it.
function ring(memory, address) {
  const view = new DataView(memory.buffer, address);
  let head = 0;
  return {
    claim() { view.setUint32(32768, ++head, true); return head - 1; },
    fill(index, { features, action, explored, y, target, score }) {
      const word = features | action << 16 | explored << 17 | y << 18 | target << 19 | (Math.floor(index / 4096) & 0x7ff) << 20 | 0x80000000;
      view.setInt32((index % 4096) * 8 + 4, score, true);
      view.setUint32((index % 4096) * 8, word >>> 0, true);
    },
    push(fields) { this.fill(this.claim(), fields); },
  };
}

test("a first-lap slot that is claimed but not yet filled is not read as a record", () => {
  const memory = new WebAssembly.Memory({ initial: 3, maximum: 3, shared: true });
  const addresses = [65536, 131072], cursors = [0, 0];
  const first = ring(memory, addresses[0]);
  // The zeroed slot already carries lap tag 0, the tag the reader expects.
  const claimed = first.claim();
  assert.deepEqual(readDecisions(memory, addresses, cursors), { records: [], dropped: 0 });
  assert.deepEqual(cursors, [0, 0]);
  first.fill(claimed, { features: 5, action: 1, explored: 0, y: 0, target: 1, score: 6 });
  assert.deepEqual(readDecisions(memory, addresses, cursors).records,
    [{ node: 0, target: 1, features: 5, action: 1, explored: false, y: 0, score: 6 }]);
});

test("ring decoding handles an empty ring, both nodes, a wrap and an unfinished record", () => {
  const memory = new WebAssembly.Memory({ initial: 3, maximum: 3, shared: true });
  const addresses = [65536, 131072], cursors = [0, 0];
  assert.deepEqual(readDecisions(memory, addresses, cursors), { records: [], dropped: 0 });

  const rings = addresses.map(address => ring(memory, address));
  rings[0].push({ features: 0x1fff, action: 1, explored: 1, y: 1, target: 0, score: -9 });
  rings[1].push({ features: 3, action: 0, explored: 0, y: 0, target: 1, score: 12 });
  assert.deepEqual(readDecisions(memory, addresses, cursors), { dropped: 0, records: [
    { node: 0, target: 0, features: 0x1fff, action: 1, explored: true, y: 1, score: -9 },
    { node: 1, target: 1, features: 3, action: 0, explored: false, y: 0, score: 12 }] });
  assert.deepEqual(readDecisions(memory, addresses, cursors), { records: [], dropped: 0 });

  // A lap and a half: the reader keeps the newest full ring.
  for (let i = 1; i < 6144; ++i) rings[0].push({ features: 1, action: 1, explored: 0, y: 1, target: 0, score: i });
  const wrapped = readDecisions(memory, addresses, cursors);
  assert.equal(wrapped.dropped, 6143 - 4096);
  assert.equal(wrapped.records.length, 4096);
  assert.deepEqual([wrapped.records[0].score, wrapped.records.at(-1).score], [2048, 6143]);
  assert.deepEqual(cursors, [6144, 1]);

  // A slot claimed but not yet written holds the previous lap's record.
  const claimed = rings[0].claim();
  rings[0].push({ features: 1, action: 0, explored: 0, y: 0, target: 0, score: 77 });
  assert.deepEqual(readDecisions(memory, addresses, cursors).records, []);
  rings[0].fill(claimed, { features: 1, action: 0, explored: 0, y: 1, target: 0, score: 76 });
  assert.deepEqual(readDecisions(memory, addresses, cursors).records.map(r => r.score), [76, 77]);
});

test("placement state survives encoding and rejects damage and other versions", () => {
  const learner = createPlacement({ rate: 0.2 });
  learner.observe([record(0b1001, 1, 1), record(0b101, 0, 1)]);
  const bytes = encodePlacement(learner.state());
  assert.deepEqual(decodePlacement(bytes), learner.state());
  assert.equal(decodePlacement(bytes).examples, 2);

  const damaged = Buffer.from(bytes);
  damaged[40] ^= 1;
  assert.throws(() => decodePlacement(damaged), /checksum mismatch/);
  const future = Buffer.from(bytes);
  future.writeUInt32LE(2, 4);
  future.writeUInt32LE(crc32(future.subarray(0, -4)), future.length - 4);
  assert.throws(() => decodePlacement(future), /unsupported version/);
  assert.throws(() => decodePlacement(bytes.subarray(0, 40)), /checksum mismatch/);
  assert.throws(() => decodePlacement(Buffer.alloc(160)), /Invalid placement state/);
});

test("the training loop publishes a policy, follows the page wait and resumes from its bytes", () => {
  const memory = new WebAssembly.Memory({ initial: 4, maximum: 4, shared: true });
  const view = new DataView(memory.buffer);
  const options = { memory, policy: 65536, decisions: 131072 };
  const loop = placementLoop(options);
  loop.tick();
  assert.deepEqual([view.getUint32(65536, true), view.getInt32(65540, true), view.getUint32(65544, true)], [1, 0, 5]);
  assert.equal(loop.stats().restored, false);

  loop.wait("primary", { waitNs: 3_000_000, waited: 10 });
  loop.wait("secondary", { waitNs: 5_000_000, waited: 10 });
  ring(memory, 131072 + 65536).push({ features: 0b10001, action: 1, explored: 0, y: 1, target: 1, score: 9 });
  loop.tick();
  assert.equal(loop.stats().meanWaitUs, 400);
  loop.wait("primary", { waitNs: 43_000_000, waited: 20 });
  loop.tick();
  assert.equal(loop.stats().meanWaitUs, 4000, "only the waits since the last tick count");
  assert.ok(view.getInt32(65540, true) < 0, "slow pages lower the threshold");
  assert.equal(loop.stats().examples, 1);

  const resumed = placementLoop({ ...options, seed: loop.bytes() });
  assert.deepEqual(resumed.weights(), loop.weights());
  assert.deepEqual([resumed.stats().examples, resumed.stats().restored], [1, true]);
});

const shape = { kernel: "a".repeat(64), cpus: 4, primaryCpus: 2, memoryMiB: 128, numa: true };
function pageWeights(prior) {
  const bytes = Buffer.alloc(36);
  bytes.write("UKPM");
  [1, 1, 65536, 2048].forEach((n, i) => bytes.writeUInt32LE(n, 4 + 4 * i));
  bytes.fill(prior, 28, 32);
  bytes.writeUInt32LE(crc32(bytes.subarray(0, -4)), 32);
  return bytes;
}

test("a model file from before placement learning gains the state and stays readable by the earlier reader", async t => {
  const dir = await mkdtemp(join(tmpdir(), "uk-placement-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "weights");
  const oldRead = "SELECT identity, p, s, digest FROM model WHERE id=1";
  const oldWrite = "INSERT OR REPLACE INTO model(id,identity,p,s,digest) VALUES (1,?,?,?,?)";

  // The file as the earlier format created it, with one saved pair.
  const created = new DatabaseSync(path);
  created.exec(`PRAGMA application_id=${0x554b4d31};
    CREATE TABLE model (id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL,
      p BLOB NOT NULL, s BLOB NOT NULL, digest TEXT NOT NULL) STRICT`);
  created.close();
  const first = openPageModel(path, shape);
  first.save(pageWeights(6), pageWeights(7));
  first.close();
  const legacy = new DatabaseSync(path);
  legacy.exec("ALTER TABLE model DROP COLUMN placement");
  const original = legacy.prepare(oldRead).get();
  legacy.close();

  const placement = encodePlacement(createPlacement().state());
  const migrated = openPageModel(path, shape);
  try {
    assert.deepEqual(migrated.seed, { primary: pageWeights(6), secondary: pageWeights(7) });
    assert.equal(migrated.placement, undefined);
    migrated.save(pageWeights(6), pageWeights(7), placement);
  } finally { migrated.close(); }

  const reader = new DatabaseSync(path);
  assert.deepEqual(reader.prepare(oldRead).get(), original, "identity, both weight blobs and the digest are unchanged");
  reader.close();

  const restored = openPageModel(path, shape);
  try {
    assert.deepEqual(restored.placement, placement);
    assert.deepEqual(decodePlacement(restored.placement), createPlacement().state());
    restored.save(pageWeights(8), pageWeights(9));
  } finally { restored.close(); }
  const kept = openPageModel(path, shape);
  try {
    assert.deepEqual(kept.seed, { primary: pageWeights(8), secondary: pageWeights(9) });
    assert.deepEqual(kept.placement, placement, "a session without a learner keeps the stored state");
  } finally { kept.close(); }

  // The earlier writer replaces the row; the next open still accepts the file.
  const writer = new DatabaseSync(path);
  writer.prepare(oldWrite).run(original.identity, original.p, original.s, original.digest);
  writer.close();
  const after = openPageModel(path, shape);
  try {
    assert.deepEqual(after.seed, { primary: pageWeights(6), secondary: pageWeights(7) });
    assert.equal(after.placement, undefined);
  } finally { after.close(); }
});
