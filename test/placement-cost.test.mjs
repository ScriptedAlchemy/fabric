import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { crc32 } from "node:zlib";
import { createPlacement, decodePlacement, defaultCoefficients, describeStratum, encodePlacement, legacyPolicyStride as maxMembers, placementLayout, memberIdentities, placementLoop, priceWake, readDecisions, spillCost, strataCount, stratumOf, writePolicy } from "../federation/fabric/placement.mjs";
import { checkGroupOwners, combineOwners, ownerSampler, regionPublisher } from "../federation/fabric/region-owners.mjs";
import { openPageModel } from "../federation/page-model.mjs";

const policy = (waitUs, extra = {}) => ({ ...defaultCoefficients, waitUs, ...extra });
const bothWays = policy([[0, 400], [400, 0]]);
const at = (from, to, stratum) => (from * maxMembers + to) * strataCount + stratum;

// The two-member model of the previous round: one signed score, positive for
// node 1, and an override per stratum. Kept to show the per-member model
// reproduces it when the task's memory lies on one member.
function previousPriceWake(policy, { score, chosenNode, runnable = 0, sinceMove }) {
  const node = score > 0 ? 1 : 0;
  if (!score || chosenNode === node) return undefined;
  const wait = policy.waitUs[node][chosenNode];
  if (!wait) return undefined;
  const recent = sinceMove !== undefined && sinceMove < policy.dwellJiffies;
  const faults = Math.floor(Math.min(Math.abs(score), 4095) * Math.min(policy.faultWeight, 0xffff) * Math.min(wait, 0xffffff) / 256);
  const stay = Math.min(faults, 1 << 28) + Math.min(policy.rqWeight, 0xfffff) * Math.min(runnable, 255);
  const migrate = Math.min(policy.migrateCost, 1 << 28), margin = Math.min(policy.margin, 1 << 28);
  const move = migrate + (recent ? 1 << 30 : 0);
  const gain = stay - migrate - margin;
  const stratum = stratumOf(gain, runnable > 0, recent);
  const override = policy.override?.[stratum] ?? 0;
  return { stay, move, stratum, held: !override && recent && gain > 0,
    action: (override ? override === 1 : stay > move + margin) ? "move" : "stay" };
}

// A two-member wake-up in the previous form: all of the score on one member.
function price2(policy, { score, chosenNode, ...rest }) {
  const result = priceWake(policy, { score: score > 0 ? [0, score] : [-score, 0], chosen: chosenNode, ...rest });
  if (!result) return result;
  const { target, ...decision } = result;
  assert.equal(target, 1 - chosenNode);
  return decision;
}
const override2 = strata => {
  const table = new Uint8Array(maxMembers * maxMembers * strataCount);
  strata.forEach((value, stratum) => { table[at(0, 1, stratum)] = value; table[at(1, 0, stratum)] = value; });
  return table;
};

test("a task moves only when staying costs more than moving plus the margin", () => {
  // 1200 µs to migrate and a 300 µs margin: at 400 µs a page, a score of 4 is the first to clear them.
  assert.deepEqual(price2(bothWays, { score: 3, chosenNode: 0 }), { stay: 1200, move: 1200, stratum: stratumOf(-300, false, false), held: false, action: "stay" });
  assert.deepEqual(price2(bothWays, { score: 4, chosenNode: 0 }), { stay: 1600, move: 1200, stratum: stratumOf(100, false, false), held: false, action: "move" });
  const level = policy([[0, 0], [500, 0]], { margin: 0, migrateCost: 1500 });
  assert.equal(price2(level, { score: 3, chosenNode: 0 }).action, "stay", "equal prices stay");
  assert.equal(price2({ ...level, margin: 499 }, { score: 4, chosenNode: 0 }).action, "move");
  assert.equal(price2({ ...level, margin: 500 }, { score: 4, chosenNode: 0 }).action, "stay");
  // Q8 fault weight, rounded down as the kernel shifts.
  assert.equal(price2(policy([[0, 0], [333, 0]], { faultWeight: 129 }), { score: 5, chosenNode: 0 }).stay, Math.floor(5 * 129 * 333 / 256));
});

test("no score, no measured wait or memory already on the chosen member leaves Linux's choice", () => {
  const slow = policy([[0, 0xffffff], [0xffffff, 0]]);
  assert.equal(price2(slow, { score: 0, chosenNode: 0 }), undefined, "latency without locality evidence never moves a task");
  assert.equal(price2(slow, { score: 0, chosenNode: 1, runnable: 200 }), undefined);
  assert.equal(price2(policy([[0, 0], [0, 0]]), { score: 4000, chosenNode: 0 }), undefined, "an unknown wait prices nothing");
  assert.equal(price2(slow, { score: 9, chosenNode: 1 }), undefined, "memory on member 1, chosen on member 1");
  assert.equal(price2(slow, { score: -9, chosenNode: 0 }), undefined);
  assert.equal(price2(slow, { score: 1, chosenNode: 0 }).action, "move");
});

test("each direction is priced by its own wait", () => {
  // Faults on member 0 for data on member 1 wait 2 ms; the other direction 100 µs.
  const uneven = policy([[0, 100], [2000, 0]]);
  assert.equal(price2(uneven, { score: 4, chosenNode: 0 }).action, "move");
  assert.equal(price2(uneven, { score: -4, chosenNode: 1 }).action, "stay");
  assert.equal(price2(uneven, { score: -4, chosenNode: 1 }).stay, 400);
  // Only one direction measured: the other is not decided at all.
  const oneWay = policy([[0, 0], [2000, 0]]);
  assert.equal(price2(oneWay, { score: 4, chosenNode: 0 }).action, "move");
  assert.equal(price2(oneWay, { score: -4, chosenNode: 1 }), undefined);
});

test("the dwell holds a task that moved recently, whatever staying costs", () => {
  const wake = { score: 4095, chosenNode: 0, runnable: 255 };
  const worst = policy([[0, 0], [0xffffff, 0]], { faultWeight: 0xffff, rqWeight: 0xfffff });
  assert.equal(price2(worst, wake).action, "move");
  const held = price2(worst, { ...wake, sinceMove: 199 });
  assert.deepEqual([held.action, held.held], ["stay", true]);
  assert.ok(held.move > held.stay, "no clamped stay price outweighs the dwell penalty");
  assert.ok(Number.isSafeInteger(held.stay) && held.stay < 2 ** 30);
  const released = price2(worst, { ...wake, sinceMove: 200 });
  assert.deepEqual([released.action, released.held], ["move", false]);
  assert.equal(price2(bothWays, { score: 2, chosenNode: 0, sinceMove: 0 }).held, false, "a stay the prices chose is not a hold");
});

test("work queued on the chosen CPU raises the price of staying", () => {
  const idle = price2(bothWays, { score: 2, chosenNode: 0 });
  const busy = price2(bothWays, { score: 2, chosenNode: 0, runnable: 2 });
  assert.deepEqual([idle.stay, idle.action], [800, "stay"]);
  assert.deepEqual([busy.stay, busy.action], [800 + 2 * 700, "move"]);
  assert.notEqual(idle.stratum, busy.stratum);
  assert.equal(price2(bothWays, { score: 2, chosenNode: 0, runnable: 5000 }).stay, 800 + 255 * 700, "the queue length is clamped");
});

test("with two members and the memory on one, the per-member model decides as the previous one did", () => {
  let seed = 12345;
  const next = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 16) % n; };
  const pick = values => values[next(values.length)];
  let priced = 0;
  for (let i = 0; i < 20000; ++i) {
    const waits = [[0, pick([0, 1, 100, 400, 2000, 0xffffff, 0x1000000])], [pick([0, 1, 100, 400, 2000, 0xffffff]), 0]];
    const strata = Array.from({ length: strataCount }, () => next(8) === 0 ? 1 + next(2) : 0);
    const coefficients = { migrateCost: pick([0, 1200, 5000, 2 ** 29]), faultWeight: pick([0, 129, 256, 0x10000]), rqWeight: pick([0, 700, 0x100000]),
      margin: pick([0, 300, 2 ** 29]), dwellJiffies: pick([0, 200]) };
    const wake = { score: pick([-1, 1]) * pick([0, 1, 3, 4, 50, 4095, 9000]), chosenNode: next(2), runnable: pick([0, 1, 2, 300]), sinceMove: pick([undefined, 0, 199, 200]) };
    const expected = previousPriceWake({ ...coefficients, waitUs: waits, override: strata }, wake);
    assert.deepEqual(price2({ ...coefficients, waitUs: waits, override: override2(strata) }, wake), expected, JSON.stringify({ coefficients, waits, wake }));
    if (expected) priced++;
  }
  assert.ok(priced > 5000, `${priced} priced wake-ups`);
});

test("with three members the task moves to the cheapest idle member", () => {
  const even = policy([[0, 400, 400], [400, 0, 400], [400, 400, 0]]);
  // Staying on the primary waits for 8 units elsewhere; on member 1 for 2, on member 2 for 6.
  const wake = { score: [0, 6, 2], chosen: 0 };
  assert.deepEqual(priceWake(even, wake), { stay: 3200, move: 1200 + 800, target: 1, stratum: stratumOf(3200 - 800 - 1500, false, false), held: false, action: "move" });
  const second = priceWake(even, { ...wake, idle: [2] });
  assert.deepEqual([second.target, second.move, second.action], [2, 1200 + 2400, "stay"], "only member 2 has an idle CPU");
  assert.equal(priceWake(even, { ...wake, idle: [] }), undefined, "no idle member, no decision");
  assert.equal(priceWake(even, { score: [0, 0, 0], chosen: 0 }), undefined, "an all-zero score never moves");
  assert.equal(priceWake(even, { score: [0, 0, 0], chosen: 2, runnable: 255 }), undefined);
  assert.equal(priceWake(even, { score: [5, 0, 0], chosen: 0, runnable: 255 }), undefined, "memory only where Linux chose");
  // Equal move prices go to the lower member, as the kernel's loop does.
  assert.equal(priceWake(even, { score: [0, 4, 4], chosen: 0 }).target, 1);
});

test("an unknown wait adds nothing to staying and rules out the member it prices", () => {
  const waits = [[0, 400, 400], [400, 0, 400], [0, 0, 0]];
  // Member 2's data has no measured wait to member 1 or to the primary.
  const decision = priceWake(policy(waits), { score: [0, 6, 2], chosen: 0 });
  assert.deepEqual([decision.stay, decision.target, decision.move], [2400, 2, 1200 + 2400], "member 2's memory adds nothing to staying and member 1 is ruled out");
  assert.equal(decision.action, "stay");
  // A zero score on that member makes its unknown wait irrelevant.
  assert.equal(priceWake(policy(waits), { score: [0, 6, 0], chosen: 0 }).target, 1);
  // Staying on the primary with memory only on member 2 has no known wait at all: unpriced.
  assert.equal(priceWake(policy(waits), { score: [0, 0, 6], chosen: 0, runnable: 255 }), undefined);
});

test("waits are asymmetric: [data member][faulting member]", () => {
  // Faults on member 2 wait 50 µs for anything; faults on member 1 wait 3 ms.
  const waits = [[0, 3000, 50], [400, 0, 50], [400, 3000, 0]];
  const decision = priceWake(policy(waits), { score: [0, 3, 3], chosen: 0 });
  assert.deepEqual([decision.target, decision.move, decision.stay], [2, 1200 + 150, 2400]);
  assert.equal(decision.action, "move");
  const reverse = priceWake(policy(waits), { score: [3, 3, 0], chosen: 2 });
  assert.deepEqual([reverse.stay, reverse.target, reverse.move, reverse.action], [300, 0, 1200 + 1200, "stay"]);
});

test("a pair's override replaces the prices for that pair and stratum only", () => {
  const even = policy([[0, 400, 400], [400, 0, 400], [400, 400, 0]]);
  const wake = { score: [0, 3, 0], chosen: 0 };
  const { stratum, action } = priceWake(even, wake);
  assert.equal(action, "stay");
  const override = new Uint8Array(maxMembers * maxMembers * strataCount);
  override[at(0, 2, stratum)] = 1;
  assert.equal(priceWake({ ...even, override }, wake).action, "stay", "another pair's override");
  override[at(0, 1, stratum)] = 1;
  assert.equal(priceWake({ ...even, override }, wake).action, "move");
  assert.equal(priceWake({ ...even, override }, { score: [0, 1, 0], chosen: 0 }).action, "stay", "another stratum");
  const recent = priceWake(bothWays, { score: [0, 8], chosen: 0, sinceMove: 1 });
  override[at(0, 1, recent.stratum)] = 1;
  assert.deepEqual([recent.action, priceWake({ ...bothWays, override }, { score: [0, 8], chosen: 0, sinceMove: 1 }).action], ["stay", "move"]);
  override[at(0, 1, stratum)] = 2;
  assert.equal(priceWake({ ...even, override }, wake).action, "stay");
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

// Outcomes of one pair: the task ran where the action put it.
const outcomes = (stratum, action, good, total, explored = false, from = 0, to = 1) => Array.from({ length: total }, (_, i) =>
  ({ node: action ? to : from, from, to, stratum, action, explored, y: i < good ? 1 : 0, score: 0 }));

test("an override needs enough outcomes of both actions and rates that clearly differ", () => {
  const calibration = createPlacement({ decay: 1 });
  const overrides = () => calibration.overrides().subarray(at(0, 1, 0), at(0, 1, strataCount));
  calibration.observe([...outcomes(3, 1, 19, 19, true), ...outcomes(3, 0, 0, 500)]);
  assert.equal(overrides()[3], 0, "19 explored moves are below minSamples");
  calibration.observe(outcomes(3, 1, 1, 1, true));
  assert.equal(overrides()[3], 1, "moving found the memory, staying did not");

  calibration.observe([...outcomes(7, 0, 15, 20), ...outcomes(7, 0, 15, 20, true), ...outcomes(7, 1, 4, 40)]);
  assert.equal(overrides()[7], 2, "greedy and explored outcomes of one action pool");

  calibration.observe([...outcomes(9, 1, 14, 25, true), ...outcomes(9, 0, 100, 250)]);
  assert.equal(overrides()[9], 0, "56% against 40% on 25 samples overlaps");
  calibration.observe([...outcomes(10, 1, 30, 30), ...outcomes(10, 0, 30, 30, true)]);
  assert.equal(overrides()[10], 0, "equal rates");
  assert.deepEqual(Array.from(calibration.overrides()).filter(Boolean), [1, 2], "the other direction learned nothing");

  assert.deepEqual(calibration.strata().find(row => row.stratum === 3), { from: "primary", to: "secondary", stratum: 3, favours: "stay", gainFromUs: 0, busy: true, recent: true,
    move: { greedy: { good: 0, total: 0 }, explored: { good: 20, total: 20 } },
    stay: { greedy: { good: 0, total: 500 }, explored: { good: 0, total: 0 } }, override: "move" });
  assert.deepEqual(calibration.strata().map(row => [row.stratum, row.override]), [[3, "move"], [7, "stay"], [9, "prices"], [10, "prices"]]);

  calibration.observe([{ ...outcomes(3, 1, 1, 1)[0], node: 0 }]);
  calibration.observe([{ ...outcomes(3, 1, 1, 1)[0], from: 5 }]);
  assert.deepEqual(calibration.stats(), { examples: 935, displaced: 2 }, "a task that left its chosen member, or a member outside the layout, teaches nothing");
});

test("three members keep a table per direction", () => {
  const calibration = createPlacement({ identities: ["a", "b", "c"], decay: 1 });
  calibration.observe([...outcomes(5, 1, 30, 30, true, 2, 1), ...outcomes(5, 0, 0, 30, false, 2, 1)]);
  const table = calibration.overrides();
  assert.equal(table[at(2, 1, 5)], 1);
  assert.deepEqual([table[at(1, 2, 5)], table[at(0, 1, 5)], table[at(2, 0, 5)]], [0, 0, 0]);
  assert.deepEqual(calibration.strata().map(row => [row.from, row.to, row.stratum, row.override]), [["c", "b", 5, "move"]]);
});

test("old outcomes fade until an override lapses", () => {
  const calibration = createPlacement({ decay: 0.5 });
  calibration.observe([...outcomes(3, 1, 40, 40, true), ...outcomes(3, 0, 0, 40)]);
  assert.equal(calibration.overrides()[at(0, 1, 3)], 1);
  calibration.decay();
  assert.equal(calibration.overrides()[at(0, 1, 3)], 1);
  calibration.decay();
  assert.equal(calibration.overrides()[at(0, 1, 3)], 0, "10 samples each are below minSamples");
  assert.throws(() => createPlacement({ pairs: [{ from: "primary", to: "secondary", counts: [1, 2] }] }), /384 placement counts/);
  assert.throws(() => createPlacement({ coefficients: { ...defaultCoefficients, margin: -1 } }), /unsigned 32-bit placement margin/);
  assert.throws(() => createPlacement({ identities: ["a", "a"] }), /distinct member identities/);
  assert.throws(() => createPlacement({ identities: Array.from({ length: 257 }, (_, i) => String(i)) }), /2 to 256/);
});

test("the policy table is written in the kernel's layout and only where it changed", () => {
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true });
  const override = new Uint8Array(maxMembers * maxMembers * strataCount);
  override[at(1, 2, 47)] = 2;
  const table = { enabled: true, exploreShift: 5, migrateCost: 11, faultWeight: 12, rqWeight: 13, margin: 14, dwellJiffies: 15, waitUs: [[0, 17, 19], [18, 0, 0]], override };
  assert.equal(writePolicy(memory, 65536, table), true);
  assert.equal(writePolicy(memory, 65536, table), false);
  const view = new DataView(memory.buffer, 65536);
  assert.deepEqual(Array.from({ length: 7 }, (_, i) => view.getUint32(4 * i, true)), [1, 5, 11, 12, 13, 14, 15]);
  // u32 wait_us[8][8] from byte 28, then u8 override[8][8][48] from byte 284.
  const wait = (data, faulting) => view.getUint32(28 + 4 * (data * 8 + faulting), true);
  assert.deepEqual([wait(0, 1), wait(0, 2), wait(1, 0), wait(2, 0), wait(7, 7)], [17, 19, 18, 0, 0]);
  assert.deepEqual([view.getUint8(284 + (8 + 2) * 48 + 47), view.getUint8(284 + (8 + 2) * 48 + 46), view.getUint8(284 + 3072)], [2, 0, 0]);
});

// What kw_fabric_outcome() writes: the record, then a head that already counts it.
function ring(memory, address) {
  const view = new DataView(memory.buffer, address);
  let head = 0;
  return {
    claim() { view.setUint32(32768, ++head, true); return head - 1; },
    fill(index, { stratum, action, explored, y, from, to, score }) {
      const word = stratum | from << 8 | to << 12 | action << 16 | explored << 17 | y << 18 | (Math.floor(index / 4096) & 0x7ff) << 20 | 0x80000000;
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
  first.fill(claimed, { stratum: 5, action: 1, explored: 0, y: 0, from: 1, to: 0, score: 6 });
  assert.deepEqual(readDecisions(memory, addresses, cursors).records,
    [{ node: 0, from: 1, to: 0, stratum: 5, action: 1, explored: false, y: 0, score: 6 }]);
});

test("ring decoding handles an empty ring, every member, a wrap and an unfinished record", () => {
  const memory = new WebAssembly.Memory({ initial: 4, maximum: 4, shared: true });
  const addresses = [65536, 131072, 196608], cursors = [0, 0, 0];
  assert.deepEqual(readDecisions(memory, addresses, cursors), { records: [], dropped: 0 });

  const rings = addresses.map(address => ring(memory, address));
  rings[0].push({ stratum: 47, action: 1, explored: 1, y: 1, from: 2, to: 0, score: -9 });
  rings[1].push({ stratum: 3, action: 0, explored: 0, y: 0, from: 1, to: 2, score: 12 });
  rings[2].push({ stratum: 4, action: 1, explored: 0, y: 1, from: 7, to: 2, score: 1 });
  assert.deepEqual(readDecisions(memory, addresses, cursors), { dropped: 0, records: [
    { node: 0, from: 2, to: 0, stratum: 47, action: 1, explored: true, y: 1, score: -9 },
    { node: 1, from: 1, to: 2, stratum: 3, action: 0, explored: false, y: 0, score: 12 },
    { node: 2, from: 7, to: 2, stratum: 4, action: 1, explored: false, y: 1, score: 1 }] });
  assert.deepEqual(readDecisions(memory, addresses, cursors), { records: [], dropped: 0 });

  // A lap and a half: the reader keeps the newest full ring.
  for (let i = 1; i < 6144; ++i) rings[0].push({ stratum: 1, action: 1, explored: 0, y: 1, from: 1, to: 0, score: i });
  const wrapped = readDecisions(memory, addresses, cursors);
  assert.equal(wrapped.dropped, 6143 - 4096);
  assert.equal(wrapped.records.length, 4096);
  assert.deepEqual([wrapped.records[0].score, wrapped.records.at(-1).score], [2048, 6143]);
  assert.deepEqual(cursors, [6144, 1, 1]);

  // A slot claimed but not yet written holds the previous lap's record.
  const claimed = rings[0].claim();
  rings[0].push({ stratum: 1, action: 0, explored: 0, y: 0, from: 0, to: 1, score: 77 });
  assert.deepEqual(readDecisions(memory, addresses, cursors).records, []);
  rings[0].fill(claimed, { stratum: 1, action: 0, explored: 0, y: 1, from: 0, to: 1, score: 76 });
  assert.deepEqual(readDecisions(memory, addresses, cursors).records.map(r => r.score), [76, 77]);
});

const legacyRow = () => {
  // The 152-byte state of the earlier learned policy: 16 weights.
  const legacy = Buffer.alloc(152);
  [0x4c504b55, 1, 16].forEach((n, i) => legacy.writeUInt32LE(n, 4 * i));
  legacy.writeDoubleLE(1600, 12);
  legacy.writeDoubleLE(-2, 20);
  legacy.writeUInt32LE(crc32(legacy.subarray(0, -4)), 148);
  return legacy;
};
// A version 2 row: one table of 384 counts for both directions of two hosts.
function version2Row(margin, counts, examples) {
  const bytes = Buffer.alloc(12 + 8 + 20 + 384 * 8 + 4);
  [0x4c504b55, 2, strataCount].forEach((n, i) => bytes.writeUInt32LE(n, 4 * i));
  bytes.writeDoubleLE(examples, 12);
  [1200, 256, 700, margin, 200].forEach((n, i) => bytes.writeUInt32LE(n, 20 + 4 * i));
  counts.forEach((n, i) => bytes.writeDoubleLE(n, 40 + 8 * i));
  bytes.writeUInt32LE(crc32(bytes.subarray(0, -4)), bytes.length - 4);
  return bytes;
}

test("placement state survives encoding, reads versions 1 and 2 and rejects damage", () => {
  const calibration = createPlacement({ identities: ["mac", "linux-a", "linux-b"], coefficients: { ...defaultCoefficients, margin: 77 } });
  calibration.observe([...outcomes(4, 1, 1, 2, false, 0, 2), ...outcomes(40, 0, 1, 1, true, 1, 0)]);
  calibration.decay();
  const bytes = encodePlacement(calibration.state());
  assert.deepEqual(decodePlacement(bytes), calibration.state());
  assert.equal(decodePlacement(bytes).pairs.length, 2, "only observed directions consume storage");
  const restored = createPlacement({ ...decodePlacement(bytes), identities: ["mac", "linux-a", "linux-b"] });
  assert.deepEqual([restored.strata(), restored.coefficients.margin, restored.stats().examples], [calibration.strata(), 77, 3]);

  assert.deepEqual(decodePlacement(legacyRow()), {});
  assert.deepEqual(createPlacement(decodePlacement(legacyRow())).state(), createPlacement().state());
  const torn = legacyRow();
  torn[30] ^= 1;
  assert.throws(() => decodePlacement(torn), /checksum mismatch/);

  // Version 2: the one table served both directions, so it still does for two members.
  const counts = new Array(384).fill(0);
  [counts[3 * 8 + 4 + 2], counts[3 * 8 + 4 + 3], counts[3 * 8 + 1]] = [30, 30, 30];
  const v2 = decodePlacement(version2Row(55, counts, 90));
  assert.deepEqual(v2, { coefficients: { ...defaultCoefficients, margin: 55 }, pooled: counts, examples: 90 });
  const two = createPlacement({ ...v2, identities: ["mac", "linux"] });
  assert.deepEqual([two.overrides()[at(0, 1, 3)], two.overrides()[at(1, 0, 3)], two.coefficients.margin, two.stats().examples], [1, 1, 55, 90]);
  const three = createPlacement({ ...v2, identities: ["mac", "linux-a", "linux-b"] });
  assert.deepEqual([three.strata(), Array.from(three.overrides()).some(Boolean), three.coefficients.margin], [[], false, 55], "a larger layout starts empty but keeps the coefficients");

  const damaged = Buffer.from(bytes);
  damaged[60] ^= 1;
  assert.throws(() => decodePlacement(damaged), /checksum mismatch/);
  const future = Buffer.from(bytes);
  future.writeUInt32LE(4, 4);
  future.writeUInt32LE(crc32(future.subarray(0, -4)), future.length - 4);
  assert.throws(() => decodePlacement(future), /unsupported version/);
  const overlong = Buffer.from(bytes);
  overlong.writeUInt32LE(7, 40);
  overlong.writeUInt32LE(crc32(overlong.subarray(0, -4)), overlong.length - 4);
  assert.throws(() => decodePlacement(overlong), /Invalid placement state/, "a pair count past the end");
  assert.throws(() => decodePlacement(bytes.subarray(0, 40)), /checksum mismatch/);
  assert.throws(() => decodePlacement(Buffer.alloc(160)), /Invalid placement state/);
});

test("restored calibration follows member identities across a changed layout", () => {
  const first = createPlacement({ identities: ["mac", "linux-a", "linux-b"], decay: 1 });
  first.observe([...outcomes(6, 1, 30, 30, true, 1, 2), ...outcomes(6, 0, 0, 30, false, 1, 2), ...outcomes(9, 1, 30, 30, true, 0, 2), ...outcomes(9, 0, 0, 30, false, 0, 2)]);
  const saved = decodePlacement(encodePlacement(first.state()));

  // linux-b is gone and linux-c is new; linux-a is now member 2.
  const next = createPlacement({ ...saved, identities: ["mac", "linux-c", "linux-a"], decay: 1 });
  assert.deepEqual(Array.from(next.overrides()).flatMap((v, i) => v ? [i] : []), [], "every learned pair involved linux-b");
  assert.deepEqual(next.strata(), []);
  // The absent member's pairs are kept, unused, and come back with it.
  const back = createPlacement({ ...decodePlacement(encodePlacement(next.state())), identities: ["linux-b", "linux-a", "mac"], decay: 1 });
  const table = back.overrides();
  assert.deepEqual([table[at(1, 0, 6)], table[at(2, 0, 9)]], [1, 1], "linux-a to linux-b and mac to linux-b at their new indices");
  assert.equal(Array.from(table).filter(Boolean).length, 2);
  assert.deepEqual(back.strata().map(row => [row.from, row.to, row.stratum]), [["linux-a", "linux-b", 6], ["mac", "linux-b", 9]]);
  assert.equal(back.state().pairs.length, 2, "observed pairs survive moving away and returning");
});

test("member identities stay distinct when hosts share a name", () => {
  assert.deepEqual(memberIdentities(["mac", "mac", "linux", "mac"]), ["mac", "mac#2", "linux", "mac#3"]);
});

test("the loop prices each member's faults by that member's waits and resumes from its bytes", () => {
  const memory = new WebAssembly.Memory({ initial: 6, maximum: 6, shared: true });
  const view = new DataView(memory.buffer);
  const options = { memory, policy: 65536, decisions: 131072, identities: ["primary", "secondary"] };
  const words = () => Array.from({ length: 7 }, (_, i) => view.getUint32(65536 + 4 * i, true));
  const wait = (data, faulting) => view.getUint32(65536 + 28 + 4 * (data * 8 + faulting), true);
  const waits = () => [wait(0, 1), wait(1, 0)];
  const loop = placementLoop(options);
  loop.tick();
  assert.deepEqual(words(), [1, 5, 1200, 256, 700, 300, 200]);
  assert.deepEqual(waits(), [0, 0], "no wait is known before a sample");
  assert.deepEqual(loop.stats(), { examples: 0, displaced: 0, dropped: 0, outcomeScores: [{ samples: 0, sum: 0 }, { samples: 0, sum: 0 }], members: ["primary", "secondary"], waitUs: [0, 0],
    coefficients: defaultCoefficients, exploreShift: 5, restored: false });

  loop.wait(0, { waitNs: 3_000_000, waited: 10 });
  loop.tick();
  assert.deepEqual(waits(), [0, 300], "the primary's waits price data on member 1");
  loop.wait(1, { waitNs: 50_000_000, waited: 10 });
  loop.wait(0, { waitNs: 3_000_000, waited: 10 });
  loop.tick();
  assert.deepEqual(waits(), [5000, 300], "an interval without a wait keeps the last mean");
  loop.wait(0, { waitNs: 43_000_000, waited: 20 });
  loop.wait(1, { waitNs: 50_000_100, waited: 11 });
  loop.tick();
  assert.deepEqual(waits(), [1, 4000], "only the waits since the last call count, and a measured wait is never 0");
  assert.deepEqual(loop.stats().waitUs, [4000, 1]);

  const member1 = ring(memory, 131072 + 65536);
  for (let i = 0; i < 30; ++i) member1.push({ stratum: 2, action: 1, explored: 1, y: 1, from: 0, to: 1, score: 9 });
  const member0 = ring(memory, 131072);
  for (let i = 0; i < 30; ++i) member0.push({ stratum: 2, action: 0, explored: 0, y: 0, from: 0, to: 1, score: 9 });
  loop.tick();
  assert.equal(view.getUint8(65536 + 284 + at(0, 1, 2)), 1, "the override reaches the kernel's table");
  assert.equal(loop.stats().examples, 60);
  assert.deepEqual(loop.stats().outcomeScores, [{ samples: 30, sum: 270 }, { samples: 30, sum: 270 }]);
  assert.deepEqual(loop.strata().map(row => [row.from, row.to, row.stratum, row.override, row.move.explored.total, row.stay.greedy.total]), [["primary", "secondary", 2, "move", 30, 30]]);

  const resumed = placementLoop({ ...options, seed: loop.bytes() });
  assert.deepEqual(resumed.strata(), loop.strata());
  assert.deepEqual([resumed.stats().examples, resumed.stats().restored, resumed.stats().waitUs], [60, true, [0, 0]]);
});

test("shadow comparisons keep the executed and recommended CPUs distinct and preserve the saved model", () => {
  const memory = new WebAssembly.Memory({ initial: 5, maximum: 5, shared: true });
  const policy = 65536, decisions = 131072;
  const calibration = createPlacement({ identities: ["a", "b"] });
  calibration.observe(outcomes(2, 1, 8, 10));
  const seed = encodePlacement(calibration.state());
  const options = { memory, policy, decisions, identities: ["a", "b"], wide: true, seed };
  const loop = placementLoop({ ...options, shadowOnly: true });
  loop.tick();
  assert.equal(new Uint32Array(memory.buffer, policy, 1)[0], 2);
  const ring = new Uint32Array(memory.buffer, decisions, 16384);
  const flags = (1 << 19) | (1 << 17) | 0x80000000;
  const pair = (3 << 16) | 7;
  ring.set([flags, (3 << 16) | 0xfff9, pair, flags, (7 << 16) | 1, pair, flags, (4 << 16) | 2, pair]);
  Atomics.store(ring, 4096 * 3, 3);
  loop.tick();
  const comparison = loop.stats().shadow;
  assert.deepEqual(comparison, { sampled: 3, exploredSamples: 3, disagreements: 3, disagreementsRanOnLinuxCpu: 1, disagreementsRanOnRecommendedCpu: 1,
    lastDisagreement: { shadow: true, linuxCpu: 3, recommendedCpu: 7, sampledCpu: 4, node: 0, source: "sched-class", score: 2, explored: true, y: 0 } });
  assert.deepEqual(loop.stats().outcomeScores[0], { samples: 3, sum: -4 });
  assert.deepEqual(loop.bytes(), seed);
  assert.equal(loop.stats().examples, 10);
  const resumed = placementLoop({ ...options, shadowOnly: true });
  resumed.tick();
  assert.equal(resumed.stats().shadow.sampled, 0);
  ring.set([flags, 3 << 16, pair], 3 * 3);
  Atomics.store(ring, 4096 * 3, 4);
  resumed.bind(1, "new peer");
  resumed.tick();
  assert.equal(new Uint32Array(memory.buffer, policy, 1)[0], 2);
  assert.equal(resumed.stats().shadow.sampled, 1);
  const active = placementLoop(options);
  active.tick();
  assert.equal(active.stats().examples, 10, "an active learner must ignore shadow rows retained in a resumed ring");
  assert.throws(() => placementLayout(memory, {}, 2, true), /shadow placement ABI/);
});

test("the first publication clears restored prices and later removes an override when its evidence fades", () => {
  const memory = new WebAssembly.Memory({ initial: 5, maximum: 5, shared: true });
  const policy = 65536, decisions = 131072, stride = 2;
  const prices = new Uint32Array(memory.buffer, policy + 28, stride * stride);
  const overrides = new Uint8Array(memory.buffer, policy + 28 + prices.byteLength, stride * stride * strataCount);
  prices.fill(417);
  overrides.fill(2);
  const calibration = createPlacement({ identities: ["a", "b"] });
  for (let i = 0; i < 21; ++i) calibration.observe([
    { node: 1, from: 0, to: 1, stratum: 3, action: 1, explored: true, y: 1 },
    { node: 0, from: 0, to: 1, stratum: 3, action: 0, explored: false, y: 0 },
  ]);
  const loop = placementLoop({ memory, policy, decisions, identities: ["a", "b"], wide: true, seed: encodePlacement(calibration.state()) });
  loop.tick();
  assert.deepEqual([...prices], [0, 0, 0, 0]);
  assert.deepEqual([...overrides].filter(Boolean), [1]);
  for (let i = 0; i < 50; ++i) loop.tick();
  assert.deepEqual([...overrides].filter(Boolean), []);
});

test("with three members each member's pager prices data elsewhere when it faults", () => {
  const memory = new WebAssembly.Memory({ initial: 6, maximum: 6, shared: true });
  const view = new DataView(memory.buffer);
  const wait = (data, faulting) => view.getUint32(65536 + 28 + 4 * (data * 8 + faulting), true);
  const loop = placementLoop({ memory, policy: 65536, decisions: 131072, identities: ["mac", "mac#2", "mac#3"] });
  loop.wait(0, { waitNs: 1_000_000, waited: 10 });
  loop.wait(2, { waitNs: 3_000_000, waited: 10 });
  loop.tick();
  assert.deepEqual([wait(1, 0), wait(2, 0), wait(0, 2), wait(1, 2)], [100, 100, 300, 300]);
  assert.deepEqual([wait(0, 1), wait(2, 1)], [0, 0], "member 1 reported no waits: unknown, not copied");
  assert.deepEqual(loop.stats().waitUs, [100, 0, 300]);
  // Member 2's ring is read too.
  ring(memory, 131072 + 2 * 65536).push({ stratum: 1, action: 1, explored: 0, y: 1, from: 0, to: 2, score: 4 });
  loop.tick();
  assert.equal(loop.stats().examples, 1);
});

test("live CPU slot calibration follows its provider across boots", () => {
  const memory = new WebAssembly.Memory({ initial: 6, maximum: 6, shared: true });
  const options = { memory, policy: 65536, decisions: 131072, identities: ["primary", "initial", "slot:spare"] };
  const previous = placementLoop(options);
  const a = JSON.stringify(["spare", "spark"]), b = JSON.stringify(["spare", "mac"]);
  previous.bind(2, a);
  ring(memory, 131072 + 2 * 65536).push({ stratum: 5, action: 1, explored: 0, y: 1, from: 0, to: 2, score: 4 });
  previous.tick();
  const restored = placementLoop({ ...options, seed: previous.bytes() });
  restored.bind(2, b);
  assert.deepEqual(restored.strata(), []);
  restored.bind(2, a);
  assert.deepEqual(restored.strata().map(({ from, to, stratum }) => [from, to, stratum]), [["primary", a, 5]]);
});

test("the owner table combines the primary's vote with the group's leaf", () => {
  const native = Buffer.from(Int8Array.of(-1, 1, 0, 1, 1, -1).buffer);
  assert.deepEqual(Array.from(combineOwners(native)), [1, 2, 0, 2, 2, 1], "without a group the peer is leaf 0, owner 2");
  const group = Uint16Array.of(3, 3, 2, 0, 1, 4);
  assert.deepEqual(Array.from(combineOwners(native, group)), [1, 3, 0, 0, 0, 1],
    "the primary's own regions stay 1; a leaf region needs the directory's leaf id");
  checkGroupOwners(Uint16Array.of(0, 2, 2, 0, 0, 0), 6, 3);
  assert.throws(() => checkGroupOwners(Uint16Array.of(0, 5, 0, 0, 0, 0), 6, 3), /Region owner 5 names no leaf of 3/);
  assert.throws(() => checkGroupOwners(new Uint16Array(5), 6, 3), /Expected 6 region owners/);
  assert.throws(() => checkGroupOwners(new Uint8Array(6), 6, 3), /Expected 6 region owners/);
});

test("the group sampler runs one scan at a time, expires old tables and discards late ones", async () => {
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const scans = [];
  const sampler = ownerSampler({ regionOwners: () => { const scan = Promise.withResolvers(); scans.push(scan); return scan.promise; }, leaves: 2, layout: "a" });
  const native = Buffer.from(Int8Array.of(-1, 1, 1, 1).buffer);
  const neutral = [0, 0, 0, 0];
  assert.deepEqual(Array.from(sampler.tick(native)), neutral, "nothing to combine before the first table");
  await flush();
  assert.equal(scans.length, 1);
  assert.deepEqual(Array.from(sampler.tick(native)), neutral);
  await flush();
  assert.equal(scans.length, 1, "a tick that finds a scan pending skips");
  scans[0].resolve(Uint16Array.of(0, 2, 3, 0));
  await flush();
  // The table's scan began at tick 1; it serves ticks 3 and 4, and tick 2's skip left nothing pending.
  assert.deepEqual(Array.from(sampler.tick(native)), [1, 2, 3, 0]);
  await flush();
  assert.equal(scans.length, 2);
  assert.deepEqual(Array.from(sampler.tick(native)), [1, 2, 3, 0]);
  assert.deepEqual(Array.from(sampler.tick(native)), neutral, "more than three periods old");
  assert.deepEqual(Array.from(sampler.tick(native)), neutral);
  assert.deepEqual(sampler.stats(), { tables: 1, stale: 2, discarded: 0, skipped: 4, rejected: 0, failed: 0, regionsByOwner: [4, 0, 0, 0] });

  scans[1].resolve(Uint16Array.of(0, 9, 0, 0));
  await flush();
  assert.deepEqual(Array.from(sampler.tick(native)), neutral, "an out-of-range table is rejected, not used");
  await flush();
  scans[2].resolve(Uint16Array.of(0, 3, 3, 2));
  await flush();
  assert.deepEqual(Array.from(sampler.tick(native)), [1, 3, 3, 2], "a fresh valid table ends the neutral spell");
  assert.deepEqual(sampler.stats().regionsByOwner, [0, 1, 1, 2]);
  await flush();
  sampler.relayout("b");
  assert.deepEqual(Array.from(sampler.tick(native)), neutral, "a new layout drops the old table");
  scans[3].resolve(Uint16Array.of(0, 2, 2, 2));
  await flush();
  assert.deepEqual(Array.from(sampler.tick(native)), neutral, "a scan begun under the old layout is discarded");
  await flush();
  sampler.stop();
  scans[4].resolve(Uint16Array.of(0, 2, 2, 2));
  await flush();
  assert.deepEqual(sampler.stats(), { tables: 2, stale: 3, discarded: 2, skipped: 5, rejected: 1, failed: 0, regionsByOwner: [4, 0, 0, 0] });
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

test("publishing region ownership writes only changed blocks of the coherent guest", () => {
  for (const Type of [Uint8Array, Uint16Array]) {
    const target = new Type(new SharedArrayBuffer(8196));
    target.fill(17);
    const publisher = regionPublisher(target);
    const source = new Type(target.length);
    publisher.publish(source);
    assert.deepEqual(target, source);
    publisher.publish(source);
    assert.equal(publisher.stats().writtenBytes, target.byteLength);
    source[source.length - 1] = 3;
    publisher.publish(source);
    assert.deepEqual(target, source);
    assert.deepEqual(publisher.stats(), { updates: 3, writtenBytes: target.byteLength + 4, consideredBytes: 3 * target.byteLength });
  }
});

test("a wide policy prices every eligible member and restores its ordered pair", () => {
  const members = 32, words = 3, ring = 65536, policy = ring, decisions = 2 * ring;
  const memory = new WebAssembly.Memory({ initial: members + 2, maximum: members + 2, shared: true });
  const descriptor = new Uint32Array(memory.buffer, 0, 5);
  descriptor.set([256, 2, members, policy, decisions]);
  const exported = { kw_fabric_members: { value: 0 }, kw_fabric_layout: { value: 4 } };
  const layout = placementLayout(memory, exported, members);
  const identities = Array.from({ length: members }, (_, i) => "member-" + i);
  const loop = placementLoop({ memory, ...layout, identities });
  for (let m = 0; m < members; m++) loop.wait(m, { waited: 1, waitNs: 400000 });
  const words32 = new Uint32Array(memory.buffer, decisions + 31 * ring, ring / 4);
  const from = 16, to = 31, action = (1 << 16), outcome = (1 << 18);
  words32.set([0x80000000 | 5 | action | outcome, 12, (from << 16) | to]);
  words32[4096 * words] = 1;
  loop.tick();
  assert.equal(loop.stats().examples, 1);
  assert.deepEqual(loop.strata().map(r => [r.from,r.to]), [["member-16","member-31"]]);
  const wait = new Uint32Array(memory.buffer, policy + 28, members * members);
  assert.equal(wait[16 * members + 31], 400);
  const score = new Array(members).fill(0);
  score[31] = 9;
  const waitUs = Array.from({ length: members }, (_, i) => wait.subarray(i * members, (i + 1) * members));
  assert.equal(priceWake({ ...defaultCoefficients, waitUs }, { score, chosen: 16 }).target, 31);
  const restored = createPlacement({ ...decodePlacement(loop.bytes()), identities });
  assert.equal(restored.state().pairs.length, 1);
  assert.equal(restored.strata()[0].to, "member-31");
  assert.throws(() => placementLayout(memory, exported, members + 1), /Invalid runtime/);
  const fresh = createPlacement({ identities: Array.from({ length: 256 }, (_, i) => "n" + i) });
  assert.equal(fresh.state().pairs.length, 0);
});

test("spillCost writes each member's wait into a kernel that exports the table", () => {
  const memory = new WebAssembly.Memory({ initial: 3, maximum: 3, shared: true });
  assert.equal(spillCost(memory, {}), undefined);
  const header = new Uint32Array(memory.buffer, 65536, 2), waits = new BigUint64Array(memory.buffer, 65536 + 8, 4);
  assert.throws(() => spillCost(memory, { kw_fabric_spill_cost: { value: 65536 } }), /spill-cost layout/);
  header.set([1, 2]);
  assert.throws(() => spillCost(memory, { kw_fabric_spill_cost: { value: 65544 } }), /spill-cost layout/);
  // A memory64 kernel exports the address as a BigInt.
  const spill = spillCost(memory, { kw_fabric_spill_cost: { value: 65536n } });
  spill.wait(0, 1500.4);
  spill.wait(1, 7);
  spill.wait(2, 9);
  assert.deepEqual([...waits], [1500n, 7n, 0n, 0n]);
});
