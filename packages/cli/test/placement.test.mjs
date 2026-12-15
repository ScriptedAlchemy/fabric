import assert from "node:assert/strict";
import test from "node:test";
import { offer, providerCapabilities } from "../../contract/test/fixtures.ts";
import { eligibleMembers } from "../src/placement.ts";
import { hostCpuSampler } from "../src/host-cpu.ts";
import { spanFailure } from "../src/fleet.ts";

test("only a distributed failure after dispatch with no confirmed refusal warns about side effects", () => {
  const exit = { error: "member lost" };
  assert.equal(spanFailure({ exit, records: [] }).state, "refused");
  const records = [{ exit }];
  assert.equal(spanFailure({ exit: { ...exit, neverStarted: true }, records }).state, "refused");
  const lost = spanFailure({ exit, records });
  assert.equal(lost.state, "unknown");
  assert.match(lost.problem, /member lost.*side effects before retrying/);
  assert.equal(spanFailure({ exit: { status: 7 }, records }), undefined);
});

test("automatic placement selects only providers that can admit the guest", () => {
  const ready = (name, changes = {}) => {
    const id = "SHA256:" + name[0].repeat(64);
    return { state: "ready", capabilities: { ...providerCapabilities, name, id }, offer: { ...offer, provider: id, ...changes } };
  };
  const fleet = [ready("beta"), ready("delta", { freeSlots: 0 }), ready("alpha"),
    ready("charlie", { freeMemoryMiB: 1 }), ready("echo", { freeCores: 1 }), { state: "unreachable" }];
  const size = { cpus: 2, memoryMiB: 512 };
  assert.deepEqual(eligibleMembers(fleet, size, false).map(view => view.capabilities.name), ["alpha", "beta"]);
  assert.deepEqual(eligibleMembers(fleet, size, true), []);
  assert.deepEqual(eligibleMembers(fleet, { memoryMiB: 4096 }, false), []);
});

test("provider CPU use compares counters between offers and omits unavailable samples", () => {
  let clock = 0;
  let times = { busy: 12, idle: 50 };
  const sample = hostCpuSampler(() => times, () => clock);
  assert.equal(sample(), undefined);
  times = { busy: 15, idle: 59 };
  clock = 1000;
  assert.equal(sample(), 25);
  times = { busy: 15, idle: 75 };
  assert.equal(sample(), 25);
  clock = 2000;
  assert.equal(sample(), 0);
  clock = 3000;
  assert.equal(sample(), undefined);
});
