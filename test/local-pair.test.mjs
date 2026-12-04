import assert from "node:assert/strict";
import test from "node:test";
import { checkWork, cpuMask } from "../demos/fabric/local-pair.mjs";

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
