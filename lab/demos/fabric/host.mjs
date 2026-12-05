// One host of a two-host fabric trial. Imports the federated machine with the
// standard runtime and runs boot, setup, an unpinned compiler workload and the
// pinned shared-counter proof. Every phase prints both endpoints' counters.
// spec.commands adds one phase per shell command, run in order in the guest.
//   node lab/demos/fabric/host.mjs primary|secondary <base64 JSON spec>
// RDMA queue coordinates travel over this process's stdio (FABRIC-RDMA lines),
// which lab/scripts/fabric-launch.mjs relays between hosts. Payload uses verbs only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "../../federation/node.mjs";
import { ClusterFileDisk } from "../../federation/cluster-disk.mjs";
import { measureRspack } from "../../../demos/cluster/rspack-learning.mjs";
import { checkSparkGuest, isSparkPair, sparkTrialShape } from "./spark-cpus.mjs";
import { trialHost } from "./trial-host.mjs";
import { stdioExchange } from "./exchange.mjs";

const [role, encoded] = process.argv.slice(2);
assert.ok(["primary", "secondary"].includes(role) && encoded, "Expected primary|secondary <base64 JSON spec>");
const spec = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
const emit = (type, value) => process.stdout.write(`${type} ${JSON.stringify({ trial: spec.trial, role, timeMs: Date.now(), ...value })}\n`);

const exchange = stdioExchange();
let sparkPair = isSparkPair(spec.trialHosts ?? []);
if (sparkPair) Object.assign(spec, sparkTrialShape(spec));
const entry = URL.canParse(spec.manifest) ? spec.manifest : pathToFileURL(resolve(spec.manifest)).href;
const federation = createInstance({ name: `fabric_${role}`, plugins: [nodeRemotes()],
  remotes: [{ name: "unkernel_remote", entry, type: "script" }] });
const machine = await federation.loadRemote("unkernel_remote/machine");
const transport = { ...spec.transport, exchange };
const kernel = spec.kernel ? new Uint8Array(await readFile(spec.kernel)) : undefined;
const log = message => process.stderr.write(`${message}\n`);

if (role === "secondary") {
  const result = await machine.join({ kernel, fabric: { transport, policy: spec.policy, maxMemoryMiB: spec.memoryMiB, log } });
  emit("RESULT", { phase: "final", stats: result.stats, receipts: result.receipts, transport: result.transport, capabilities: summarize(result.capabilities) });
  process.exit(0);
}

function summarize(capabilities) {
  return Object.fromEntries(Object.entries(capabilities).map(([k, v]) => [k, v?.available ?? v]));
}

// Numeric counter deltas between two endpoint snapshots.
function delta(after, before = {}) {
  const out = {};
  for (const [key, value] of Object.entries(after ?? {})) {
    // Fault counters reset on every snapshot, so they already cover one phase.
    if (typeof value === "number" && !["timeMs", "windowPeak", "windowInFlightPeak", "prefetchInFlight", "modelRestored", "ownershipMlTrainingCount", "pageSize",
      "readFaults", "writeFaults", "faultedPages", "loadAverage1m", "otherNodeProcesses", "rdmaBridges"].includes(key)) {
      out[key] = value - (before[key] ?? 0);
    } else if (key !== "timeMs") out[key] = value;
  }
  return out;
}

const busy = /^cpu(\d+) (\d+) (\d+) (\d+) (\d+) (\d+) (\d+) (\d+)/;
async function cpuTimes(vm) {
  const { stdout } = await vm.exec("cat", ["/proc/stat"]);
  const times = [];
  for (const line of stdout.split("\n")) {
    const m = busy.exec(line);
    if (m) times[Number(m[1])] = [m[2], m[3], m[4], m[7], m[8]].reduce((s, v) => s + Number(v), 0);
  }
  return times;
}

async function runFixtures(vm, phases, phase) {
  // Setup: the proof binaries, TinyCC with its libraries, and one translation unit per vCPU.
  const names = phases.includes("unpinned") ? ["tcc", "ld-linux-aarch64.so.1", "libm.so.6", "libpthread.so.0", "libdl.so.2", "libc.so.6"] : [];
  const files = Object.fromEntries(await Promise.all(names.map(async name =>
    [name, new Uint8Array(await readFile(join(spec.compiler, name)))])));
  files.threads = new Uint8Array(await readFile(spec.threads));
  if (phases.includes("memory")) files.touch = new Uint8Array(await readFile(spec.touch));
  const units = phases.includes("unpinned") ? spec.units ?? spec.cpus : 0;
  const expected = [];
  const scratch = await mkdtemp(join(tmpdir(), "fabric-reference-"));
  try {
    for (let unit = 0; unit < units; ++unit) {
      const source = Array.from({ length: 192 }, (_, i) =>
        `unsigned f${unit}_${i}(unsigned x) { for(unsigned k=0;k<8;k++) x=(x^(x>>13))*${(2 * i + 3) * (2 * unit + 1)}u+k; return x; }\n`).join("");
      files[`u${unit}.c`] = new TextEncoder().encode(source);
      execFileSync(join(spec.compiler, "tcc"), ["-c", "-x", "c", "-", "-o", join(scratch, "r.o")], { input: source });
      expected.push(createHash("sha256").update(await readFile(join(scratch, "r.o"))).digest("hex"));
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  await vm.mount("/inputs", files, { readOnly: true });
  const setup = await vm.exec("sh", ["-ec", "mkdir /tmp/build; cp /inputs/* /tmp/build/; chmod 700 /tmp/build/*"], { timeout: 600_000 });
  assert.equal(setup.exitCode, 0, JSON.stringify(setup));
  await phase("setup", { units });

  if (phases.includes("memory")) {
    const meminfo = (await vm.exec("cat", ["/proc/meminfo"])).stdout;
    const touched = await vm.exec("/tmp/build/touch", [String(spec.touchMiB)], { timeout: 3_600_000 });
    assert.equal(touched.exitCode, 0, JSON.stringify(touched));
    assert.match(touched.stdout, /mismatches 0/);
    await phase("memory", { output: touched.stdout.trim(), memTotalKiB: Number(/MemTotal:\s+(\d+)/.exec(meminfo)[1]) });
  }

  // Unpinned: Linux places every compiler process on any of the 40 vCPUs.
  if (units) {
    const build = await vm.exec("sh", ["-ec", `cd /tmp/build
  pids=''
  i=0
  while [ $i -lt ${units} ]; do
    ./ld-linux-aarch64.so.1 --library-path . ./tcc -c -x c - -o u$i.o < u$i.c &
    pids="$pids $!"
    i=$((i+1))
  done
  for pid in $pids; do wait $pid || exit 1; done
  i=0
  while [ $i -lt ${units} ]; do sha256sum u$i.o; i=$((i+1)); done`], { timeout: 1_800_000 });
    assert.equal(build.exitCode, 0, JSON.stringify(build));
    const hashes = build.stdout.trim().split("\n").map(line => line.split(/\s+/)[0]);
    assert.deepEqual(hashes, expected, "Guest objects differ from the native reference build");
    await phase("unpinned", { units, objectsMatched: hashes.length });
  }

  // Pinned control: CPUs 0 and the last vCPU increment one heap counter.
  if (phases.includes("pinned")) {
    const proof = await vm.exec("/tmp/build/threads", [], { timeout: 600_000 });
    assert.equal(proof.exitCode, 0, JSON.stringify(proof));
    assert.match(proof.stdout, new RegExp(`CPUs 0 and ${spec.cpus - 1} updated one heap counter to 2048`));
    await phase("pinned", { output: proof.stdout.trim() });
  }
}

const bootStart = performance.now();
const phases = spec.phases ?? ["unpinned", "pinned"];
if (phases.includes("rspack") && !spec.rspackDisk) throw new Error("The Rspack phase needs an idle Rspack build disk");
const disk = phases.includes("rspack") ? new ClusterFileDisk(spec.rspackDisk) : undefined;
let vm;
try {
  const local = await trialHost();
  function validateCpuGrant({ cpus, primaryCpus, host, capabilities }) {
    sparkPair ||= isSparkPair([local, { host, platform: capabilities?.platform, hardwareModel: capabilities?.hardwareModel }]);
    if (sparkPair) Object.assign(spec, sparkTrialShape({ cpus, primaryCpus }));
  }
  vm = await machine.boot({ kernel, cpus: spec.cpus, memoryMiB: spec.memoryMiB, fabric: {
    ...(disk && { disks: [disk] }), validateCpuGrant, transport, policy: spec.policy, numa: spec.numa, residencyAffinity: spec.residencyAffinity, placement: spec.placement, modelPath: spec.modelPath, modelTransferFrom: spec.modelTransferFrom, primaryCpus: spec.primaryCpus, jit: spec.jit,
    bootTimeoutMs: spec.bootTimeoutMs ?? 900_000, log, onOutput: bytes => process.stderr.write(bytes) } });
  const hosts = vm.fabric.hosts;
  const physicalPair = isSparkPair([
    { host: hosts.primary, platform: vm.fabric.capabilities.host, hardwareModel: vm.fabric.capabilities.hardwareModel },
    { host: hosts.secondary, platform: vm.fabric.remoteCapabilities?.platform, hardwareModel: vm.fabric.remoteCapabilities?.hardwareModel },
  ]);
  const online = sparkPair || physicalPair ? await checkSparkGuest(vm) : undefined;
  const split = vm.fabric.cpus.secondary[0];
  let previous = { primary: {}, secondary: {} }, cpuBefore = [], phaseStart = bootStart;
  async function phase(name, extra = {}) {
    const wallMs = performance.now() - phaseStart;
    const stats = await vm.fabric.stats();
    const cpu = await cpuTimes(vm);
    const jiffies = cpu.map((v, i) => v - (cpuBefore[i] ?? 0));
    const sum = (from, to) => jiffies.slice(from, to).reduce((s, v) => s + v, 0);
    // Scheduler placement counters since boot, on kernels that report them.
    const kwmove = spec.residencyAffinity || spec.policy?.placement === "residency" ? Object.fromEntries([...(await vm.exec("cat", ["/proc/kwmove"])).stdout
      .matchAll(/((?:residency|policy|moved)_\w+) (\d+)/g)].map(([, key, value]) => [key, Number(value)])) : undefined;
    emit("RESULT", { phase: name, wallMs, ...extra, kwmove, residency: stats.residency, placement: vm.fabric.placement && { ...vm.fabric.placement.stats(), strata: vm.fabric.placement.strata() },
      guestBusyJiffies: { primaryHost: sum(0, split), secondaryHost: sum(split, jiffies.length), perCpu: jiffies },
      primary: delta(stats.primary, previous.primary), secondary: delta(stats.secondary, previous.secondary) });
    previous = stats;
    cpuBefore = cpu;
    phaseStart = performance.now();
  }
  await phase("boot", { online, hosts: vm.fabric.hosts, cpus: vm.fabric.cpus, jit: vm.stats().jit.enabled, policy: vm.fabric.policy, transport: vm.fabric.transport,
    capabilities: summarize(vm.fabric.capabilities), remoteCapabilities: vm.fabric.remoteCapabilities,
    kernelSha256: kernel ? createHash("sha256").update(kernel).digest("hex") : "remote unkernel.wasm" });

  if (phases.some(name => name !== "rspack") || spec.threads) await runFixtures(vm, phases, phase);
  if (phases.includes("rspack")) await measureRspack(vm, phase, { preflight: spec.rspackPreflight });
  for (const [index, command] of (spec.commands ?? []).entries()) {
    const started = performance.now();
    const run = await vm.exec("sh", ["-ec", command], { timeout: spec.commandTimeoutMs ?? 3_600_000 });
    const commandMs = performance.now() - started;
    assert.equal(run.exitCode, 0, JSON.stringify(run));
    await phase(`command-${index}`, { command, commandMs, stdoutBytes: Buffer.byteLength(run.stdout),
      stdoutSha256: createHash("sha256").update(run.stdout).digest("hex") });
  }
} finally {
  try { await vm?.stop(); } finally { disk?.close(); }
}
emit("RESULT", { phase: "final", receipts: vm.fabric.receipts });
process.exit(0);
