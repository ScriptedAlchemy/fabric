import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { checkWork, cpuMask } from "../lab/demos/fabric/local-pair.mjs";
import { hotUnits, kind, pagerMeter } from "../lab/demos/fabric/pair-sample.mjs";

const digest = "a".repeat(64);

test("a measured phase must prove its output", () => {
  // The first profiler ended its job phase with `wait`, which prints nothing: lost jobs looked fast.
  assert.throws(() => checkWork(new Map(), "two", "jobs", ""), /must end by printing the sha256/);
  assert.throws(() => checkWork(new Map(), "two", "jobs", "16 jobs done"), /must end by printing the sha256/);
  // A build that found none of its libraries hashed nothing, and the empty digest passed as proof.
  assert.throws(() => checkWork(new Map(), "one", "cargo", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"), /hashed empty output/);
  const seen = new Map();
  checkWork(seen, "one", "jobs", digest);
  checkWork(seen, "two", "jobs", digest);
  assert.throws(() => checkWork(seen, "two", "jobs", "b".repeat(64)), /differs from an earlier phase/);
  checkWork(seen, "idle", "idle", "b".repeat(64));
});

test("CPU masks cover a Spark pair", () => {
  // `1 << cpus` wraps at 32: with 20 CPUs per member the second member's mask held one CPU.
  assert.equal(cpuMask(0, 20), "fffff");
  assert.equal(cpuMask(20, 20), "fffff00000");
  assert.equal(cpuMask(16, 16), "ffff0000");
  assert.equal(cpuMask(32, 32), "ffffffff00000000");
});

// Two pagers as vm.fabric.stats() sees them: fault counts and hot units reset
// on every read, waits and wire bytes only grow.
function fakePair() {
  const sides = { primary: { faults: new Map(), waited: 0, sent: 0 }, secondary: { faults: new Map(), waited: 0, sent: 0 } };
  const reads = [];
  return {
    reads,
    fault(side, page, reads = 1, writes = 0) {
      const pager = sides[side], row = pager.faults.get(page) ?? [page, 0, 0];
      row[1] += reads; row[2] += writes;
      pager.faults.set(page, row);
      pager.waited += reads + writes;
      pager.sent += 65536 * (reads + writes);
    },
    async read(options) {
      reads.push(options);
      await Promise.resolve();
      return Object.fromEntries(Object.entries(sides).map(([name, pager]) => {
        const rows = [...pager.faults.values()];
        pager.faults = new Map();
        return [name, { waited: pager.waited, waitNs: pager.waited * 1000, wireBytesSent: pager.sent, wireBytesReceived: 0,
          readFaults: rows.reduce((n, row) => n + row[1], 0), writeFaults: rows.reduce((n, row) => n + row[2], 0), hottest: rows,
          ...(options.faultOffsets && { faultOffsets: { pageBytes: 65536, bucketBytes: 4, dropped: 0, unattributedFetches: 0, fetches: rows.length,
            rows: rows.map(([page, r, w]) => [page, 0, r, w, 1]) } }) }];
      }));
    },
  };
}

test("the sampler and measure() share one reader of the reset-on-read counters", async () => {
  // measure() read readFaults from a stats() call that reset them; a sampler
  // calling stats() in between would have taken those faults for itself.
  const pair = fakePair(), meter = pagerMeter(options => pair.read(options));
  const live = await meter.open();
  pair.fault("primary", 1, 5);                               // before the phase: the sampler's only
  const phase = await meter.open({ faultOffsets: true });
  pair.fault("primary", 2, 3, 1);
  const first = await live.take();                           // the sampler reads in the middle of the phase
  pair.fault("secondary", 2, 2, 2);
  pair.fault("secondary", 3, 0, 4);
  const [second, measured] = await Promise.all([live.take(), phase.close()]);
  pair.fault("primary", 4, 7);                               // after the phase
  const third = await live.take();

  assert.deepEqual([measured.readFaults, measured.writeFaults, measured.waited], [5, 7, 12]);
  assert.equal(measured.wireBytesSent, 12 * 65536);
  assert.deepEqual(measured.hottest, [[[2, 3, 1]], [[2, 2, 2], [3, 0, 4]]]);
  assert.deepEqual(hotUnits(measured).map(unit => [unit.page, unit.faults]), [[2, 8], [3, 4]]);
  // Which member took the faults, in total and per unit.
  assert.deepEqual([measured.primaryFaults, measured.secondaryFaults], [4, 8]);
  assert.deepEqual(hotUnits(measured).map(unit => unit.bySide), [[4, 4], [0, 4]]);
  // The phase's histogram covers its own reads, summed bucket by bucket.
  assert.deepEqual(measured.faultOffsets.map(side => side.rows), [[[2, 0, 3, 1, 1]], [[2, 0, 2, 2, 1], [3, 0, 0, 4, 1]]]);
  assert.deepEqual(measured.faultOffsets.map(side => side.fetches), [1, 2]);
  // The sampler's intervals add up to everything since it opened, with nothing counted twice.
  const lines = [first, second, third];
  assert.deepEqual(lines.map(line => line.readFaults + line.writeFaults), [9, 8, 7]);
  assert.equal(lines.reduce((n, line) => n + line.waited, 0), 24);
  assert.deepEqual(meter.totals().readFaults + meter.totals().writeFaults, 24);
  // Offsets stay on while the phase is open and stop with it.
  assert.deepEqual(pair.reads.map(options => options.faultOffsets === true), [false, true, true, true, true, false]);
});

test("a unit's pages are named by what they hold", () => {
  assert.equal(kind("stack pid 71 comm rustc cpu 3"), "stack rustc");
  assert.equal(kind("file wda ino 12 libfoo-1a2b.rlib"), "file wda .rlib");
  assert.equal(kind("file tmpfs ino 9 out3"), "file tmpfs out3");
  assert.equal(kind("slab task_struct"), "slab task_struct");
  assert.equal(kind("kernel refs 2"), "kernel (unnamed)");
});

test("only the pair's meter reads the pagers' counters", () => {
  // A second caller of vm.fabric.stats() resets the fault counts under measure() and the live sampler.
  for (const group of ["fabric", "workloads"]) {
    const directory = new URL(`../lab/demos/${group}/`, import.meta.url);
    for (const name of readdirSync(directory).filter(name => name.endsWith(".mjs"))) {
      const source = readFileSync(new URL(name, directory), "utf8");
      const harness = group === "fabric" && name === "local-pair.mjs";
      if (!harness && !source.includes("/local-pair.mjs")) continue;
      const calls = source.match(/fabric\.stats\(/g)?.length ?? 0;
      assert.equal(calls, harness ? 1 : 0, `${group}/${name} calls vm.fabric.stats(); read through the meter withPair() passes`);
    }
  }
});
