import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { crc32 } from "node:zlib";
import { createPlacement, decodePlacement, defaultCoefficients, describeStratum, encodePlacement, placementLoop, priceWake, readDecisions, strataCount, stratumOf, writePolicy } from "../federation/fabric/placement.mjs";
import { openPageModel } from "../federation/page-model.mjs";

const policy = (waitUs, extra = {}) => ({ ...defaultCoefficients, waitUs, ...extra });
const bothWays = policy([[0, 400], [400, 0]]);

test("a task moves only when staying costs more than moving plus the margin", () => {
  // 1200 µs to migrate and a 300 µs margin: at 400 µs a page, a score of 4 is the first to clear them.
  assert.deepEqual(priceWake(bothWays, { score: 3, chosenNode: 0 }), { stay: 1200, move: 1200, stratum: stratumOf(-300, false, false), held: false, action: "stay" });
  assert.deepEqual(priceWake(bothWays, { score: 4, chosenNode: 0 }), { stay: 1600, move: 1200, stratum: stratumOf(100, false, false), held: false, action: "move" });
  const level = policy([[0, 0], [500, 0]], { margin: 0, migrateCost: 1500 });
  assert.equal(priceWake(level, { score: 3, chosenNode: 0 }).action, "stay", "equal prices stay");
  assert.equal(priceWake({ ...level, margin: 499 }, { score: 4, chosenNode: 0 }).action, "move");
  assert.equal(priceWake({ ...level, margin: 500 }, { score: 4, chosenNode: 0 }).action, "stay");
  // Q8 fault weight, rounded down as the kernel shifts.
  assert.equal(priceWake(policy([[0, 0], [333, 0]], { faultWeight: 129 }), { score: 5, chosenNode: 0 }).stay, Math.floor(5 * 129 * 333 / 256));
});

test("no score, no measured wait or memory already on the chosen node leaves Linux's choice", () => {
  const slow = policy([[0, 0xffffff], [0xffffff, 0]]);
  assert.equal(priceWake(slow, { score: 0, chosenNode: 0 }), undefined, "latency without locality evidence never moves a task");
  assert.equal(priceWake(slow, { score: 0, chosenNode: 1, runnable: 200 }), undefined);
  assert.equal(priceWake(policy([[0, 0], [0, 0]]), { score: 4000, chosenNode: 0 }), undefined, "an unknown wait prices nothing");
  assert.equal(priceWake(slow, { score: 9, chosenNode: 1 }), undefined, "memory on node 1, chosen on node 1");
  assert.equal(priceWake(slow, { score: -9, chosenNode: 0 }), undefined);
  assert.equal(priceWake(slow, { score: 1, chosenNode: 0 }).action, "move");
});

test("each direction is priced by its own wait", () => {
  // Faults on node 0 for data on node 1 wait 2 ms; the other direction 100 µs.
  const uneven = policy([[0, 100], [2000, 0]]);
  assert.equal(priceWake(uneven, { score: 4, chosenNode: 0 }).action, "move");
  assert.equal(priceWake(uneven, { score: -4, chosenNode: 1 }).action, "stay");
  assert.equal(priceWake(uneven, { score: -4, chosenNode: 1 }).stay, 400);
  // Only one direction measured: the other is not decided at all.
  const oneWay = policy([[0, 0], [2000, 0]]);
  assert.equal(priceWake(oneWay, { score: 4, chosenNode: 0 }).action, "move");
  assert.equal(priceWake(oneWay, { score: -4, chosenNode: 1 }), undefined);
});

test("the dwell holds a task that moved recently, whatever staying costs", () => {
  const wake = { score: 4095, chosenNode: 0, runnable: 255 };
  const worst = policy([[0, 0], [0xffffff, 0]], { faultWeight: 0xffff, rqWeight: 0xfffff });
  assert.equal(priceWake(worst, wake).action, "move");
  const held = priceWake(worst, { ...wake, sinceMove: 199 });
  assert.deepEqual([held.action, held.held], ["stay", true]);
  assert.ok(held.move > held.stay, "no clamped stay price outweighs the dwell penalty");
  assert.ok(Number.isSafeInteger(held.stay) && held.stay < 2 ** 30);
  const released = priceWake(worst, { ...wake, sinceMove: 200 });
  assert.deepEqual([released.action, released.held], ["move", false]);
  assert.equal(priceWake(bothWays, { score: 2, chosenNode: 0, sinceMove: 0 }).held, false, "a stay the prices chose is not a hold");
});

test("work queued on the chosen CPU raises the price of staying", () => {
  const idle = priceWake(bothWays, { score: 2, chosenNode: 0 });
  const busy = priceWake(bothWays, { score: 2, chosenNode: 0, runnable: 2 });
  assert.deepEqual([idle.stay, idle.action], [800, "stay"]);
  assert.deepEqual([busy.stay, busy.action], [800 + 2 * 700, "move"]);
  assert.notEqual(idle.stratum, busy.stratum);
  assert.equal(priceWake(bothWays, { score: 2, chosenNode: 0, runnable: 5000 }).stay, 800 + 255 * 700, "the queue length is clamped");
});

test("strata stay within the table and separate sign, size, queue and dwell", () => {
  const seen = new Set();
  for (const gain of [-(2 ** 30), -16384, -16383, -4096, -1024, -256, -64, -63, -1, 0, 1, 63, 64, 255, 256, 1023, 1024, 4095, 4096, 16383, 16384, 2 ** 30]) {
    for (const busy of [false, true]) for (const recent of [false, true]) {
      const stratum = stratumOf(gain, busy, recent);
      assert.ok(Number.isInteger(stratum) && stratum >= 0 && stratum < strataCount, `gain ${gain}`);
      assert.deepEqual(describeStratum(stratum), { favours: gain > 0 ? "move" : "stay",
        gainFromUs: [16384, 4096, 1024, 256, 64, 0].find(from => Math.abs(gain) >= from), busy, recent });
      seen.add(stratum);
    }
  }
  assert.equal(seen.size, strataCount);
  assert.ok(strataCount <= 64);
});

test("a stratum's override replaces the prices in that stratum only", () => {
  const { stratum } = priceWake(bothWays, { score: 3, chosenNode: 0 });
  const override = new Uint8Array(strataCount);
  override[stratum] = 1;
  assert.equal(priceWake({ ...bothWays, override }, { score: 3, chosenNode: 0 }).action, "move");
  assert.equal(priceWake({ ...bothWays, override }, { score: 1, chosenNode: 0 }).action, "stay");
  const recent = priceWake(bothWays, { score: 8, chosenNode: 0, sinceMove: 1 });
  override[recent.stratum] = 1;
  assert.deepEqual([recent.action, priceWake({ ...bothWays, override }, { score: 8, chosenNode: 0, sinceMove: 1 }).action], ["stay", "move"]);
  override[stratum] = 2;
  assert.equal(priceWake({ ...bothWays, override }, { score: 3, chosenNode: 0 }).action, "stay");
});

const outcomes = (stratum, action, good, total, explored = false) => Array.from({ length: total }, (_, i) =>
  ({ node: action, target: action, stratum, action, explored, y: i < good ? 1 : 0, score: 0 }));

test("an override needs enough outcomes of both actions and rates that clearly differ", () => {
  const calibration = createPlacement({ decay: 1 });
  calibration.observe([...outcomes(3, 1, 19, 19, true), ...outcomes(3, 0, 0, 500)]);
  assert.equal(calibration.overrides()[3], 0, "19 explored moves are below minSamples");
  calibration.observe(outcomes(3, 1, 1, 1, true));
  assert.equal(calibration.overrides()[3], 1, "moving found the memory, staying did not");

  calibration.observe([...outcomes(7, 0, 15, 20), ...outcomes(7, 0, 15, 20, true), ...outcomes(7, 1, 4, 40)]);
  assert.equal(calibration.overrides()[7], 2, "greedy and explored outcomes of one action pool");

  calibration.observe([...outcomes(9, 1, 14, 25, true), ...outcomes(9, 0, 100, 250)]);
  assert.equal(calibration.overrides()[9], 0, "56% against 40% on 25 samples overlaps");
  calibration.observe([...outcomes(10, 1, 30, 30), ...outcomes(10, 0, 30, 30, true)]);
  assert.equal(calibration.overrides()[10], 0, "equal rates");
  assert.deepEqual(Array.from(calibration.overrides()).filter(Boolean), [1, 2]);

  assert.deepEqual(calibration.strata().find(row => row.stratum === 3), { stratum: 3, favours: "stay", gainFromUs: 0, busy: true, recent: true,
    move: { greedy: { good: 0, total: 0 }, explored: { good: 20, total: 20 } },
    stay: { greedy: { good: 0, total: 500 }, explored: { good: 0, total: 0 } }, override: "move" });
  assert.deepEqual(calibration.strata().map(row => [row.stratum, row.override]), [[3, "move"], [7, "stay"], [9, "prices"], [10, "prices"]]);

  calibration.observe([{ ...outcomes(3, 1, 1, 1)[0], node: 0 }]);
  assert.deepEqual(calibration.stats(), { examples: 935, displaced: 1 }, "a task that left its chosen node teaches nothing");
});

test("old outcomes fade until an override lapses", () => {
  const calibration = createPlacement({ decay: 0.5 });
  calibration.observe([...outcomes(3, 1, 40, 40, true), ...outcomes(3, 0, 0, 40)]);
  assert.equal(calibration.overrides()[3], 1);
  calibration.decay();
  assert.equal(calibration.overrides()[3], 1);
  calibration.decay();
  assert.equal(calibration.overrides()[3], 0, "10 samples each are below minSamples");
  assert.throws(() => createPlacement({ counts: [1, 2] }), /384 placement counts/);
  assert.throws(() => createPlacement({ coefficients: { ...defaultCoefficients, margin: -1 } }), /unsigned 32-bit placement margin/);
});

test("the policy table is written in the kernel's layout and only where it changed", () => {
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true });
  const override = new Uint8Array(strataCount);
  override[47] = 2;
  const table = { enabled: true, exploreShift: 5, migrateCost: 11, faultWeight: 12, rqWeight: 13, margin: 14, dwellJiffies: 15, waitUs: [[0, 17], [18, 0]], override };
  assert.equal(writePolicy(memory, 65536, table), true);
  assert.equal(writePolicy(memory, 65536, table), false);
  const view = new DataView(memory.buffer, 65536);
  assert.deepEqual(Array.from({ length: 11 }, (_, i) => view.getUint32(4 * i, true)), [1, 5, 11, 12, 13, 14, 15, 0, 17, 18, 0]);
  assert.deepEqual([view.getUint8(44), view.getUint8(44 + 47), view.getUint8(44 + 48)], [0, 2, 0]);
});

// What kw_fabric_outcome() writes: the record, then a head that already counts it.
function ring(memory, address) {
  const view = new DataView(memory.buffer, address);
  let head = 0;
  return {
    claim() { view.setUint32(32768, ++head, true); return head - 1; },
    fill(index, { stratum, action, explored, y, target, score }) {
      const word = stratum | action << 16 | explored << 17 | y << 18 | target << 19 | (Math.floor(index / 4096) & 0x7ff) << 20 | 0x80000000;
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
  first.fill(claimed, { stratum: 5, action: 1, explored: 0, y: 0, target: 1, score: 6 });
  assert.deepEqual(readDecisions(memory, addresses, cursors).records,
    [{ node: 0, target: 1, stratum: 5, action: 1, explored: false, y: 0, score: 6 }]);
});

test("ring decoding handles an empty ring, both nodes, a wrap and an unfinished record", () => {
  const memory = new WebAssembly.Memory({ initial: 3, maximum: 3, shared: true });
  const addresses = [65536, 131072], cursors = [0, 0];
  assert.deepEqual(readDecisions(memory, addresses, cursors), { records: [], dropped: 0 });

  const rings = addresses.map(address => ring(memory, address));
  rings[0].push({ stratum: 47, action: 1, explored: 1, y: 1, target: 0, score: -9 });
  rings[1].push({ stratum: 3, action: 0, explored: 0, y: 0, target: 1, score: 12 });
  assert.deepEqual(readDecisions(memory, addresses, cursors), { dropped: 0, records: [
    { node: 0, target: 0, stratum: 47, action: 1, explored: true, y: 1, score: -9 },
    { node: 1, target: 1, stratum: 3, action: 0, explored: false, y: 0, score: 12 }] });
  assert.deepEqual(readDecisions(memory, addresses, cursors), { records: [], dropped: 0 });

  // A lap and a half: the reader keeps the newest full ring.
  for (let i = 1; i < 6144; ++i) rings[0].push({ stratum: 1, action: 1, explored: 0, y: 1, target: 0, score: i });
  const wrapped = readDecisions(memory, addresses, cursors);
  assert.equal(wrapped.dropped, 6143 - 4096);
  assert.equal(wrapped.records.length, 4096);
  assert.deepEqual([wrapped.records[0].score, wrapped.records.at(-1).score], [2048, 6143]);
  assert.deepEqual(cursors, [6144, 1]);

  // A slot claimed but not yet written holds the previous lap's record.
  const claimed = rings[0].claim();
  rings[0].push({ stratum: 1, action: 0, explored: 0, y: 0, target: 0, score: 77 });
  assert.deepEqual(readDecisions(memory, addresses, cursors).records, []);
  rings[0].fill(claimed, { stratum: 1, action: 0, explored: 0, y: 1, target: 0, score: 76 });
  assert.deepEqual(readDecisions(memory, addresses, cursors).records.map(r => r.score), [76, 77]);
});

test("placement state survives encoding, reads a version 1 row as empty and rejects damage", () => {
  const calibration = createPlacement({ coefficients: { ...defaultCoefficients, margin: 77 } });
  calibration.observe([...outcomes(4, 1, 1, 2), ...outcomes(40, 0, 1, 1, true)]);
  calibration.decay();
  const bytes = encodePlacement(calibration.state());
  assert.deepEqual(decodePlacement(bytes), calibration.state());
  const restored = createPlacement(decodePlacement(bytes));
  assert.deepEqual([restored.strata(), restored.coefficients.margin, restored.stats().examples], [calibration.strata(), 77, 3]);

  // The 152-byte state of the earlier learned policy: 16 weights.
  const legacy = Buffer.alloc(152);
  [0x4c504b55, 1, 16].forEach((n, i) => legacy.writeUInt32LE(n, 4 * i));
  legacy.writeDoubleLE(1600, 12);
  legacy.writeDoubleLE(-2, 20);
  legacy.writeUInt32LE(crc32(legacy.subarray(0, -4)), 148);
  assert.deepEqual(decodePlacement(legacy), {});
  assert.deepEqual(createPlacement(decodePlacement(legacy)).state(), createPlacement().state());
  const torn = Buffer.from(legacy);
  torn[30] ^= 1;
  assert.throws(() => decodePlacement(torn), /checksum mismatch/);

  const damaged = Buffer.from(bytes);
  damaged[40] ^= 1;
  assert.throws(() => decodePlacement(damaged), /checksum mismatch/);
  const future = Buffer.from(bytes);
  future.writeUInt32LE(3, 4);
  future.writeUInt32LE(crc32(future.subarray(0, -4)), future.length - 4);
  assert.throws(() => decodePlacement(future), /unsupported version/);
  assert.throws(() => decodePlacement(bytes.subarray(0, 40)), /checksum mismatch/);
  assert.throws(() => decodePlacement(Buffer.alloc(160)), /Invalid placement state/);
});

test("the loop prices each direction from that host's waits and resumes from its bytes", () => {
  const memory = new WebAssembly.Memory({ initial: 4, maximum: 4, shared: true });
  const view = new DataView(memory.buffer);
  const options = { memory, policy: 65536, decisions: 131072 };
  const words = () => Array.from({ length: 11 }, (_, i) => view.getUint32(65536 + 4 * i, true));
  const loop = placementLoop(options);
  loop.tick();
  assert.deepEqual(words(), [1, 5, 1200, 256, 700, 300, 200, 0, 0, 0, 0], "no wait is known before a sample");
  assert.deepEqual(loop.stats(), { examples: 0, displaced: 0, dropped: 0, waitUs: { primary: 0, secondary: 0 },
    coefficients: defaultCoefficients, exploreShift: 5, restored: false });

  loop.wait("primary", { waitNs: 3_000_000, waited: 10 });
  loop.tick();
  assert.deepEqual(words().slice(7), [0, 0, 300, 0], "the primary's waits price data on node 1");
  loop.wait("secondary", { waitNs: 50_000_000, waited: 10 });
  loop.wait("primary", { waitNs: 3_000_000, waited: 10 });
  loop.tick();
  assert.deepEqual(words().slice(7), [0, 5000, 300, 0], "an interval without a wait keeps the last mean");
  loop.wait("primary", { waitNs: 43_000_000, waited: 20 });
  loop.wait("secondary", { waitNs: 50_000_100, waited: 11 });
  loop.tick();
  assert.deepEqual(words().slice(7), [0, 1, 4000, 0], "only the waits since the last call count, and a measured wait is never 0");
  assert.deepEqual(loop.stats().waitUs, { primary: 4000, secondary: 1 });

  const node1 = ring(memory, 131072 + 65536);
  for (let i = 0; i < 30; ++i) node1.push({ stratum: 2, action: 1, explored: 1, y: 1, target: 1, score: 9 });
  const node0 = ring(memory, 131072);
  for (let i = 0; i < 30; ++i) node0.push({ stratum: 2, action: 0, explored: 0, y: 0, target: 0, score: 9 });
  loop.tick();
  assert.equal(view.getUint8(65536 + 44 + 2), 1, "the override reaches the kernel's table");
  assert.equal(loop.stats().examples, 60);
  assert.deepEqual(loop.strata().map(row => [row.stratum, row.override, row.move.explored.total, row.stay.greedy.total]), [[2, "move", 30, 30]]);

  const resumed = placementLoop({ ...options, seed: loop.bytes() });
  assert.deepEqual(resumed.strata(), loop.strata());
  assert.deepEqual([resumed.stats().examples, resumed.stats().restored, resumed.stats().waitUs], [60, true, { primary: 0, secondary: 0 }]);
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

test("a model file from before placement gains the state and stays readable by the earlier reader", async t => {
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
