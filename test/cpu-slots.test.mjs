import assert from "node:assert/strict";
import test from "node:test";
import { reservedCpuSlots } from "../lab/federation/fabric/cpu-slots.mjs";

const leaf = { slot: "extra", member: 2, identity: "remote", cpus: [2, 3], link: "unix" };
function setup(exec, abortLeaf) {
  const active = [{ first: 1, count: 1, host: "first" }];
  const slots = reservedCpuSlots({ vm: { exec }, peer: { addLeaf: async () => leaf, abortLeaf },
    reserved: [{ slot: "extra", first: 1, count: 2 }], active, primaryCpus: 1, workersRunning: () => true, bootTimeoutMs: 1000 });
  return { active, slots };
}

test("late CPUs are reported only after Linux confirms the slot and its workers started", async () => {
  const { slots, active } = setup(async () => ({ exitCode: 0, stdout: "0-3" }), assert.fail);
  assert.equal((await slots.addLeaf({ slot: "extra" })).online, "0-3");
  assert.equal(active.at(-1).host, leaf.identity);
  await assert.rejects(slots.addLeaf({ slot: "extra" }), /already claimed/);
});

test("an unstarted rejected slot is reusable; a started slot retains its provider for retry", async () => {
  let started = false, complete = false, rollbacks = 0;
  const { slots, active } = setup(async () => ({ exitCode: 0, stdout: complete ? "0-3" : "0-1" }), async () => {
    if (started) throw new Error("CPU running");
    rollbacks++;
  });
  await assert.rejects(slots.addLeaf({ slot: "extra" }), /did not bring/);
  assert.equal(rollbacks, 1);
  assert.equal(active.length, 1);
  started = true;
  await assert.rejects(slots.addLeaf({ slot: "extra" }), { memberActive: true });
  await assert.rejects(slots.withStableCpus(assert.fail), /Finish the CPU admission/);
  complete = true;
  assert.equal((await slots.onlineLeaf("extra")).online, "0-3");
  assert.equal(active.length, 2);
});

test("snapshot and leaf activation each retain exclusive access to the CPU layout until they settle", async () => {
  const awaiting = Promise.withResolvers(), resumed = Promise.withResolvers();
  const { slots } = setup(async () => { awaiting.resolve(); await resumed.promise; return { exitCode: 0, stdout: "0-3" }; }, assert.fail);
  const done = slots.addLeaf({ slot: "extra" });
  await awaiting.promise;
  await assert.rejects(slots.withStableCpus(assert.fail), /Finish the CPU admission/);
  resumed.resolve();
  await done;
  const writing = Promise.withResolvers();
  const saved = slots.withStableCpus(() => writing.promise);
  await assert.rejects(slots.onlineLeaf("extra"), /snapshot is capturing/);
  await assert.rejects(slots.addLeaf({ slot: "extra" }), /snapshot is capturing/);
  writing.resolve(42);
  assert.equal(await saved, 42);
  assert.equal((await slots.onlineLeaf("extra")).online, "0-3");
});
