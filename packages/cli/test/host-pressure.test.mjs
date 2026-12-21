import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { computeMemoryMiB, gpuReservation, hasGb10, hostPressure } from "../src/host-pressure.ts";

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), "fabric-pressure-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("GB10 detection requires both PCI IDs and counts all CUDA compute allocations", async t => {
  const pci = await directory(t);
  const card = join(pci, "0000:01:00.0");
  await mkdir(card);
  await writeFile(join(card, "vendor"), "0x10de\n");
  await writeFile(join(card, "device"), "0x2684\n");
  assert.equal(hasGb10(pci), false);
  await writeFile(join(card, "device"), "0x2e12\n");
  assert.equal(hasGb10(pci), true);
  assert.equal(computeMemoryMiB(" 179\n101947\n"), 102126);
  assert.equal(computeMemoryMiB(""), 0);
  assert.throws(() => computeMemoryMiB("179\n[N/A]"));
});

test("the GPU reservation survives a model reload and provider restart, then expires after idle time", async t => {
  const home = await directory(t);
  let now = 1_000_000, used = 102400;
  const open = () => gpuReservation(home, async () => used, () => now);
  const gpu = open();
  assert.match(gpu.refusal(), /unavailable/);
  await gpu.refresh();
  assert.equal(gpu.refusal(), undefined);
  used = 0;
  now += 5000;
  await gpu.refresh();
  assert.equal(gpu.reservation().peak, 102400);
  const restarted = open();
  await restarted.refresh();
  assert.equal(restarted.reservation().peak, 102400);
  now += 14 * 60_000;
  used = 98000;
  await restarted.refresh();
  assert.deepEqual(restarted.reservation(), { current: 98000, peak: 102400 });
  used = 0;
  now += 2 * 60_000;
  await restarted.refresh();
  assert.deepEqual(restarted.reservation(), { current: 0, peak: 98000 });
  now += 16 * 60_000;
  assert.match(restarted.refusal(), /unavailable/);
  await restarted.refresh();
  assert.equal(restarted.reservation().peak, 0);
  assert.equal(restarted.refusal(), undefined);
});

test("a failed GPU sample blocks new work and overlapping probes never race", async t => {
  const pending = Promise.withResolvers();
  let calls = 0;
  const gpu = gpuReservation(await directory(t), async () => {
    if (++calls === 1) return pending.promise;
    throw new Error("driver unavailable");
  });
  const first = gpu.refresh();
  await gpu.refresh();
  assert.equal(calls, 1);
  pending.resolve(82000);
  await first;
  await gpu.refresh();
  assert.match(gpu.refusal(), /unavailable/);
  assert.equal(gpu.reservation().peak, 82000);
});

test("PSI, sustained swap-out and CPU saturation pause admission until ten healthy samples", () => {
  const sample = hostPressure();
  assert.equal(sample(100, { swapOut: 100000 }), undefined);
  assert.equal(sample(10, { swapOut: 102000 }), undefined);
  assert.match(sample(10, { swapOut: 104000 }), /swap-out/);
  for (let i = 0; i < 9; i++) assert.match(sample(10, { swapOut: 104000 }), /swap-out/);
  assert.equal(sample(10, { swapOut: 104000 }), undefined);
  for (let i = 0; i < 4; i++) assert.equal(sample(95, {}), undefined);
  assert.match(sample(95, {}), /CPU/);
  assert.match(sample(10, { stalled: 10 }), /PSI/);
  for (let i = 0; i < 12; i++) assert.match(sample(10, { stalled: 6 }), /PSI/);
  for (let i = 0; i < 10; i++) sample(10, { stalled: 0 });
  assert.equal(sample(10, {}), undefined);
});
