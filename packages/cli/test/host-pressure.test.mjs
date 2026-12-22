import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { computeMemoryMiB, gpuPeakFile, gpuReservation, hasGb10, hostPressure, readPressure } from "../src/host-pressure.ts";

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

test("a damaged GPU history counts as none and is replaced", async t => {
  for (const damaged of ["", "{", "null", "{}", "[1]", "[[1]]", '[["x", 5], [1.5, 2], [3, -4]]', "\0\0\0"]) {
    const home = await directory(t), now = 100 * 60_000;
    await writeFile(join(home, gpuPeakFile), damaged);
    const gpu = gpuReservation(home, async () => 700, () => now);
    assert.deepEqual(gpu.reservation(), { current: 0, peak: 0 }, damaged);
    await gpu.refresh();
    assert.equal(gpu.refusal(), undefined);
    assert.deepEqual(JSON.parse(await readFile(join(home, gpuPeakFile), "utf8")), [[100, 700]]);
  }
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

test("with ample available memory, swap-out never pauses admission and only severe stalls do", () => {
  const sample = hostPressure(2048, 1024);
  const ample = { availableMiB: 3072 };
  // ubuntu-main on 2026-12-21: about 60 GiB available, 3,040 pages/s of swap-out and 10.5% of the time stalled.
  let swapOut = 0;
  for (let i = 0; i < 20; i++) assert.equal(sample(10, { ...ample, swapOut: swapOut += 3040, stalled: 10.5 }), undefined);
  assert.equal(sample(10, { ...ample, swapOut, stalled: 39.9 }), undefined);
  assert.match(sample(10, { ...ample, swapOut, stalled: 40 }), /PSI some avg10 40%/);
  for (let i = 0; i < 12; i++) assert.match(sample(10, { ...ample, swapOut, stalled: 20 }), /PSI/);
  // Recovery needs calmer stalls, not an end to swap-out.
  for (let i = 0; i < 9; i++) assert.match(sample(10, { ...ample, swapOut: swapOut += 3040, stalled: 19 }), /PSI/);
  assert.equal(sample(10, { ...ample, swapOut: swapOut += 3040, stalled: 19 }), undefined);
  // The same readings pause admission once the margin above the floor is gone, or cannot be read.
  assert.equal(sample(10, { availableMiB: 3071, swapOut: swapOut += 3040, stalled: 0 }), undefined);
  assert.match(sample(10, { availableMiB: 3071, swapOut: swapOut += 3040, stalled: 0 }), /swap-out/);
  assert.match(hostPressure(2048, 1024)(10, { ...ample, stalled: 10, availableMiB: 3071 }), /PSI/);
  assert.match(hostPressure(2048, 1024)(10, { stalled: 10 }), /PSI/);
  // A floor of zero still leaves the default margin.
  assert.match(hostPressure(0, 1024)(10, { availableMiB: 1023, stalled: 10 }), /PSI/);
});

test("memory a model reload will take is not ample", () => {
  const sample = hostPressure(6196, 6196);
  assert.equal(sample(10, { availableMiB: 112640, stalled: 12 }, 0), undefined);
  // 100 GiB of models have just unloaded, so what looks free is promised to their reload.
  assert.match(sample(10, { availableMiB: 112640, stalled: 12 }, 102400), /PSI/);
});

test("ample memory does not hide macOS pressure or CPU load", () => {
  const sample = hostPressure(1024, 1024);
  assert.match(sample(10, { availableMiB: 65536, level: 2 }), /warning/);
  for (let i = 0; i < 10; i++) sample(10, { availableMiB: 65536, level: 1 });
  for (let i = 0; i < 4; i++) assert.equal(sample(99, { availableMiB: 65536 }), undefined);
  assert.match(sample(99, { availableMiB: 65536 }), /CPU/);
});

test("macOS samples native pressure and swap-outs independently of GPU hardware", async () => {
  const counters = await readPressure("darwin", async (command, args) => {
    if (command === "/usr/sbin/sysctl") {
      assert.deepEqual(args, ["-n", "kern.memorystatus_vm_pressure_level"]);
      return "2\n";
    }
    assert.equal(command, "/usr/bin/vm_stat");
    return "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 64.\nPages inactive: 128.\nPages purgeable: 64.\n" +
      "Swapins:  222.\nSwapouts:         123456.\n";
  });
  assert.deepEqual(counters, { level: 2, swapOut: 123456, availableMiB: 4 });
  const sample = hostPressure();
  assert.match(sample(10, counters), /warning/);
  assert.match(sample(10, { level: 4 }), /critical/);
  for (let i = 0; i < 9; i++) assert.match(sample(10, { level: 1 }), /critical/);
  assert.equal(sample(10, { level: 1 }), undefined);
});

test("CPU saturation still pauses a provider without platform pressure counters", async () => {
  const counters = await readPressure("freebsd");
  const sample = hostPressure();
  for (let i = 0; i < 4; i++) assert.equal(sample(99, counters), undefined);
  assert.match(sample(99, counters), /CPU/);
});

test("ordinary Linux providers read PSI and swap activity even without an NVIDIA driver", async () => {
  const counters = await readPressure("linux", async path => {
    if (path === "/proc/pressure/memory") return "some avg10=12.26 avg60=5.82 avg300=1.20 total=12345\n";
    if (path === "/proc/meminfo") return "MemTotal: 4096 kB\nMemAvailable: 2048 kB\n";
    assert.equal(path, "/proc/vmstat");
    return "pswpin 6543\npswpout 9876\n";
  });
  assert.deepEqual(counters, { stalled: 12.26, swapOut: 9876, availableMiB: 2 });
  assert.match(hostPressure()(0, counters), /PSI/);
});

test("a provider started by a test reads an idle host, and no other process does", () => {
  const probe = `
    import { cpus } from "node:os";
    import { hostCpuSampler } from ${JSON.stringify(new URL("../src/host-cpu.ts", import.meta.url))};
    import { readPressure } from ${JSON.stringify(new URL("../src/host-pressure.ts", import.meta.url))};
    let clock = 0;
    const sample = hostCpuSampler(undefined, () => clock);
    clock = 1000;
    console.log(JSON.stringify({ cpu: sample(), linux: await readPressure("linux"), darwin: await readPressure("darwin"),
      idle: cpus().every(({ times }) => times.user + times.sys === 0) }));`;
  // Available memory stays the real host's: only load is replaced.
  const load = ({ availableMiB, ...rest }) => rest;
  const read = (...args) => JSON.parse(execFileSync(process.execPath,
    ["--input-type=module", "--eval", probe, "--", "fabric", ...args], { encoding: "utf8" }));
  for (const args of [["up"], ["join"], ["service", "run"]]) {
    const { linux, darwin, ...rest } = read(...args);
    assert.deepEqual({ ...rest, linux: load(linux), darwin: load(darwin) }, { cpu: 0, linux: { stalled: 0, swapOut: 0 }, darwin: { level: 1, swapOut: 0 }, idle: true }, args.join(" "));
  }
  assert.equal(read("status").idle, false);
});
