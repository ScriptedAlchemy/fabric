// Boot one SMP guest per CPU count and check the count the guest brings online,
// then time one CPU-bound job per vCPU running in parallel.
//
//   node demos/smp/vcpus.mjs [--kernel bundle.wasm] [--memory MiB] [--work N] 1 2 4 16 100
//
// Exits 1 when the guest brings up fewer CPUs than requested: the host offering
// a count (vm.stats().cpus) is not the same as Linux running on it.
import { availableParallelism } from "node:os";
import { parseArgs } from "node:util";
import { createKernel } from "unkernel/node";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    kernel: { type: "string" },
    memory: { type: "string", default: "2048" },
    work: { type: "string", default: "300000" },
  },
});
const counts = (positionals.length ? positionals : ["1", "2", "4", "8", "16"]).map(Number);
const job = `awk 'BEGIN{s=0;for(i=0;i<${Number(values.work)};i++)s+=i%7;print s}' >/dev/null`;
let baseline;
let short = false;

console.log(`host ${process.platform}/${process.arch}, ${availableParallelism()} threads, Node ${process.version}`);
for (const cpus of counts) {
  const started = performance.now();
  const vm = await createKernel({ kernel: values.kernel, worker: true, cpus, memoryMiB: Number(values.memory) });
  try {
    const bootMs = performance.now() - started;
    const probe = await vm.exec("sh", ["-c", [
      "nproc",
      "cat /sys/devices/system/cpu/possible",
      "awk '/MemTotal/{print $2}' /proc/meminfo",
      "cat /sys/devices/system/cpu/kernel_max",
    ].join("; ")]);
    const [online, possible, memKiB, kernelMax] = probe.stdout.trim().split("\n");
    await vm.exec("sh", ["-c", job]);
    const script = `i=0; while [ $i -lt ${cpus} ]; do ${job} & i=$((i+1)); done; wait`;
    const t = performance.now();
    const run = await vm.exec("sh", ["-c", script]);
    const ms = performance.now() - t;
    if (run.exitCode !== 0) throw new Error(`jobs failed: ${run.stderr}`);
    // Weak scaling: N jobs on N CPUs. Ideal time stays at the 1-job time.
    const perJob = ms / cpus;
    baseline ??= perJob; // the first count, normally 1
    const row = {
      requested: cpus,
      offered: vm.stats().cpus,
      online: Number(online),
      possible,
      nrCpus: Number(kernelMax) + 1,
      memTotalMiB: Math.round(Number(memKiB) / 1024),
      bootMs: Math.round(bootMs),
      jobs: cpus,
      wallMs: Math.round(ms),
      throughputX: Number((baseline / perJob).toFixed(2)),
      hostRssMiB: Math.round(process.memoryUsage().rss / 2 ** 20),
    };
    console.log(JSON.stringify(row));
    if (row.online < cpus) {
      short = true;
      console.error(`requested ${cpus} CPUs, guest brought up ${row.online}`);
    }
  } finally {
    await vm.stop();
  }
}
process.exitCode = short ? 1 : 0;
