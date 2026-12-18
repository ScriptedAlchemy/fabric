// Add vCPUs to a running guest: boot 4 present / 2 online, start 4 CPU-bound
// workers, bring CPUs 2 and 3 online while they run, and check that Linux
// reports them online, schedules work on them, and the output is unchanged.
//   node demos/fabric/cpu-online.mjs <cpu-online kernel> <kernel without the trigger> [manifest]
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { manifestUrl } from "@fabric/cli";
import { loadNodeRemote } from "@fabric/client/node";

const [kernelPath, plainKernelPath, source] = process.argv.slice(2);
if (!kernelPath || !plainKernelPath) throw new TypeError("usage: cpu-online.mjs <cpu-online kernel> <kernel without the trigger> [manifest]");
const manifest = source === undefined ? manifestUrl() : URL.canParse(source) ? source : pathToFileURL(resolve(source));
const machine = await loadNodeRemote(manifest, "machine");
const [kernel, plainKernel] = await Promise.all([readFile(kernelPath), readFile(plainKernelPath)]);
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const since = from => Math.round(performance.now() - from);

const workers = 4, rounds = 24, chunk = 4 * 1048576;
// Round r of worker w hashes `yes w-r` cut to `chunk` bytes; the host computes the same.
const reference = Array.from({ length: workers }, (_, w) => Array.from({ length: rounds }, (_, r) => {
  const line = Buffer.from(`${w}-${r}\n`);
  return sha256(Buffer.alloc(chunk, line));
}).join("\n") + "\n");
const workload = `for w in $(seq 0 ${workers - 1}); do
  (for r in $(seq 0 ${rounds - 1}); do
     h=$(yes "$w-$r" | head -c ${chunk} | sha256sum | cut -d" " -f1)
     echo "$(cut -d" " -f1 /proc/uptime) $h" >> /tmp/w$w
   done) &
done; wait`;

async function sh(vm, script) {
  const result = await vm.exec("sh", ["-c", script]);
  assert.equal(result.exitCode, 0, result.stderr);
  return result.stdout.trim();
}
const cpuInfo = async vm => {
  const [online, present, nproc, memTotal] = (await sh(vm,
    "cat /sys/devices/system/cpu/online /sys/devices/system/cpu/present; nproc; sed -n 's/MemTotal: *//p' /proc/meminfo")).split("\n");
  return { online, present, nproc: Number(nproc), memTotalKiB: parseInt(memTotal) };
};
// user + nice + system jiffies per CPU, from /proc/stat.
const busy = async vm => Object.fromEntries((await sh(vm, "grep '^cpu[0-9]' /proc/stat")).split("\n").map(line => {
  const [name, user, nice, system] = line.split(/\s+/);
  return [name, Number(user) + Number(nice) + Number(system)];
}));
const rejection = promise => promise.then(() => assert.fail("expected a rejection"), error => ({ name: error.name, code: error.code, message: error.message }));

async function withGuest(bytes, options, body) {
  const from = performance.now();
  const vm = await machine.boot({ ...options, kernel: bytes });
  const bootMs = since(from);
  try { return await body(vm, bootMs); } finally { await vm.stop(); }
}

const report = { kernel: { path: kernelPath, sha256: sha256(kernel) }, plainKernel: { path: plainKernelPath, sha256: sha256(plainKernel) } };

// What a reserved CPU costs: MemTotal with 2 present, 4 present / 2 online, 4 online.
report.memTotalKiB = {};
for (const [label, options] of [["present2", { cpus: 2 }], ["present4online2", { cpus: 4, onlineCpus: 2 }], ["present4", { cpus: 4 }]]) {
  report.memTotalKiB[label] = await withGuest(kernel, { ...options, memoryMiB: 1024 }, async vm => (await cpuInfo(vm)).memTotalKiB);
}
report.reservePerCpuKiB = (report.memTotalKiB.present2 - report.memTotalKiB.present4online2) / 2;

report.run = await withGuest(kernel, { cpus: 4, onlineCpus: 2, memoryMiB: 1024 }, async (vm, bootMs) => {
  const run = { bootMs, before: await cpuInfo(vm) };
  assert.equal(run.before.online, "0-1");
  assert.equal(run.before.present, "0-3");
  assert.equal(run.before.nproc, 2);
  run.errors = { alreadyOnline: await rejection(vm.onlineCpu(1)), beyondPresent: await rejection(vm.onlineCpu(4)) };
  assert.equal(run.errors.alreadyOnline.code, "already-online");
  assert.equal(run.errors.beyondPresent.code, "not-present");

  await sh(vm, "rm -f /tmp/w*");
  const uptimeAtStart = Number(await sh(vm, "cut -d' ' -f1 /proc/uptime"));
  const started = performance.now();
  const job = vm.exec("sh", ["-c", workload]);
  // Let the two online CPUs work alone for a while.
  while (Number(await sh(vm, "cat /tmp/w* 2>/dev/null | wc -l")) < workers * 3) await new Promise(r => setTimeout(r, 250));
  const busyBefore = await busy(vm);
  const uptimeAtOnline = Number(await sh(vm, "cut -d' ' -f1 /proc/uptime"));
  run.onlineMs = {};
  for (const cpu of [2, 3]) {
    const from = performance.now();
    run[`online${cpu}`] = await vm.onlineCpu(cpu);
    run.onlineMs[cpu] = since(from);
  }
  run.after = await cpuInfo(vm);
  assert.equal(run.after.online, "0-3");
  assert.equal(run.after.nproc, 4);
  await new Promise(r => setTimeout(r, 3000));
  const busyAfter = await busy(vm);
  run.busyJiffiesAfterOnline = Object.fromEntries(Object.keys(busyAfter).map(cpu => [cpu, busyAfter[cpu] - (busyBefore[cpu] ?? 0)]));
  assert.ok(run.busyJiffiesAfterOnline.cpu2 > 0 && run.busyJiffiesAfterOnline.cpu3 > 0, JSON.stringify(run.busyJiffiesAfterOnline));

  const done = await job;
  assert.equal(done.exitCode, 0, done.stderr);
  run.workloadMs = since(started);
  const outputs = await Promise.all(Array.from({ length: workers }, (_, w) => sh(vm, `cat /tmp/w${w}`)));
  const rows = outputs.flatMap(text => text.split("\n").map(line => Number(line.split(" ")[0])));
  for (const [w, text] of outputs.entries()) {
    assert.equal(text.split("\n").map(line => line.split(" ")[1]).join("\n") + "\n", reference[w], `worker ${w}`);
  }
  run.outputSha256 = sha256(outputs.map(text => text.split("\n").map(line => line.split(" ")[1]).join("\n") + "\n").join(""));
  run.referenceSha256 = sha256(reference.join(""));
  // Rounds per guest second before and after the two CPUs came online.
  const last = Math.max(...rows);
  const before = rows.filter(t => t <= uptimeAtOnline).length, after = rows.length - before;
  run.throughput = {
    roundsPerSecond2Cpus: +(before / (uptimeAtOnline - uptimeAtStart)).toFixed(3),
    roundsPerSecond4Cpus: +(after / (last - uptimeAtOnline)).toFixed(3),
    rounds: { before, after },
  };
  return run;
});
assert.equal(report.run.outputSha256, report.run.referenceSha256);

report.unsupported = await withGuest(plainKernel, { cpus: 4, onlineCpus: 2, memoryMiB: 1024 }, async vm => ({
  before: await cpuInfo(vm), error: await rejection(vm.onlineCpu(2)) }));
assert.equal(report.unsupported.error.code, "unsupported");

console.log(JSON.stringify(report, null, 2));
