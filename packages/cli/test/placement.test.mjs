import assert from "node:assert/strict";
import test from "node:test";
import { nativeBackend, offer, providerCapabilities } from "../../contract/test/fixtures.ts";
import { automaticPlacement, eligibleMembers, preferSpan } from "../src/placement.ts";
import { hostCpuSampler } from "../src/host-cpu.ts";
import { spanFailure } from "../src/fleet.ts";
import { capacitySummary, discoverCommand, machineStatus } from "../src/status.ts";

test("status separates offered cores, per-guest limits and admission failures", () => {
  const capabilities = { ...providerCapabilities, limits: { ...providerCapabilities.limits, cores: 16 },
    nativeAdmissionRefusal: "Cannot allocate work disks." };
  const machine = machineStatus({ state: "ready", capabilities, offer: { ...offer, freeCores: 20 } });
  assert.equal(capacitySummary(machine), "20 CPUs free · up to 16 vCPUs per guest");
  assert.equal(machine.nativeAdmissionRefusal, capabilities.nativeAdmissionRefusal);
});

test("discover prints the pairing command for the announced ID", async t => {
  const log = t.mock.method(console, "log", () => {});
  const { id } = providerCapabilities;
  await discoverCommand([], async () => [{ id, url: "https://127.0.0.1:1234" }]);
  assert.ok(log.mock.calls.some(call => call.arguments.join(" ").endsWith("fabric add --nearby " + id)));
});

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

test("automatic placement uses completion order when matching runs overlap", () => {
  const local = { id: "local", workload: "w", mode: "local", state: "succeeded", started: 0, finished: 1000 };
  const oldSpan = { ...local, id: "old-span", mode: "span", state: "succeeded", started: 100, finished: 900, remoteProcesses: 2 };
  for (const state of ["unknown", "lost"]) {
    const newest = { ...oldSpan, id: `new-${state}`, state, started: 50, finished: 1200 };
    const choice = preferSpan([oldSpan, newest, local], "w");
    assert.equal(choice.distributed, false);
    assert.ok(choice.reason.includes(state));
    assert.match(choice.reason, /Check for side effects before retrying/);
  }
});

test("automatic AMD64 image or root placement refuses ARM64 distribution before discovery", async () => {
  const local = { id: "local", workload: "w", mode: "local", state: "succeeded", started: 0, finished: 1000 };
  const choice = await automaticPlacement([local], "w", { memoryMiB: 512 }, true, "amd64");
  assert.equal(choice.members, undefined);
  assert.match(choice.reason, /linux\/amd64/);
  assert.match(choice.reason, /Native Span agents require an ARM64 guest/);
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
  const blocked = ready("bravo");
  blocked.capabilities.backends = [...providerCapabilities.backends, nativeBackend];
  assert.deepEqual(eligibleMembers([blocked], size, false), [blocked]);
  blocked.capabilities.nativeAdmissionRefusal = "Cannot allocate work disks.";
  assert.deepEqual(eligibleMembers([blocked], size, false), []);
  assert.deepEqual(eligibleMembers([blocked], { memoryMiB: 96 }, false), [blocked]);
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
