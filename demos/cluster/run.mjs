import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkSparkGuest, pairCpus, sparkTrialShape } from "../fabric/spark-cpus.mjs";
import { measureLocality, trackPageTransfers } from "./measure.mjs";
import { normalizePolicy, pagerAttach } from "../../federation/fabric/policy.mjs";
import { bootNodeMachine, joinNodeMachine } from "../../federation/node.mjs";

const [role, socketDir, manifestPath, addonPath, workload, cpuCount = String(pairCpus), memorySize = "2048"] = process.argv.slice(2);
if (!["primary", "secondary"].includes(role) || !socketDir || !manifestPath || !addonPath ||
    (role === "primary" && !workload)) {
  throw new Error("Expected primary|secondary SOCKET_DIR MANIFEST NATIVE_ADDON [GUEST_EXECUTABLE]");
}
const { cpus, primaryCpus } = sparkTrialShape({ cpus: Number(cpuCount) });
const dir = await stat(socketDir);
assert.ok(dir.isDirectory() && dir.uid === process.getuid() && (dir.mode & 0o077) === 0,
  "Use a private socket directory owned by the current user");
const manifest = /^https?:\/\//.test(manifestPath) ? new URL(manifestPath) : pathToFileURL(resolve(manifestPath));
for (const name of ["PAGER_CONTEXT", "PAGER_LEARNED", "PAGER_LEARN_AFFINITY"]) {
  if (process.env[name] && process.env[name] !== "0") throw new Error(name + " was retired. Choose ownership with PAGER_OWNERSHIP=logistic|off and sequential reads with PAGER_READ_AHEAD=0|1.");
}
const benchmark = process.env.PAGER_BENCH === "1";
const measureProof = process.env.PAGER_MEASURE_PROOF === "1";
const readAhead = process.env.PAGER_READ_AHEAD === "1";
const compression = process.env.PAGER_COMPRESSION === "1";
const requested = process.env.PAGER_OWNERSHIP ?? "logistic";
if (requested === "1") throw new Error("PAGER_OWNERSHIP=1 was retired. Use logistic or off.");
const policy = normalizePolicy({
  ownership: requested === "0" ? "off" : requested,
  predictor: readAhead ? "window" : "off", window: Number(process.env.PAGER_WINDOW ?? 2),
  compression: compression ? "lz4" : "off", measure: benchmark || measureProof,
  // PAGER_HOLD_US=200 keeps a page a host has just won; PAGER_HOLD=adaptive makes it a per-page ceiling.
  ...(process.env.PAGER_HOLD_US && { holdUs: Number(process.env.PAGER_HOLD_US) }),
  ...(process.env.PAGER_HOLD && { hold: process.env.PAGER_HOLD }),
  ...(process.env.PAGER_POLL_US && { pollUs: Number(process.env.PAGER_POLL_US) }),
});
const rspackDisk = process.env.PAGER_RSPACK_DISK;
const modelPath = policy.ownership === "logistic"
  ? process.env.PAGER_MODEL_PATH ?? (rspackDisk ? resolve(rspackDisk) + ".model" : undefined) : undefined;
const attachNative = pagerAttach(createRequire(import.meta.url)(resolve(addonPath)), policy);
let telemetry;
const attach = (memory, fd, primary, modelSeed) => {
  const pager = attachNative(memory, fd, primary, modelSeed);
  if (measureProof || process.env.PAGER_COMPILER === "1" || rspackDisk) {
    telemetry = setInterval(() => console.log("LEARNING", JSON.stringify({ timeMs: Date.now(), ...pager.stats() })), 2000);
    telemetry.unref();
  }
  return pager;
};
const paths = ["control", "paging"].map(name => join(socketDir, name));

if (role === "secondary") {
  const listeners = paths.map(() => createServer({ pauseOnConnect: true }));
  try {
    const peers = listeners.map(server => once(server, "connection").then(([socket]) => socket));
    await Promise.all(listeners.map((server, i) => {
      const ready = once(server, "listening");
      server.listen(paths[i]);
      return ready;
    }));
    console.log(`Secondary ready on ${hostname()}`);
    const [control, paging] = await Promise.all(peers);
    for (const server of listeners) server.close();
    const { stats } = await joinNodeMachine(manifest, { control, paging, attach, policy, maxMemoryMiB: Number(workload ?? 2048) });
    console.log(`Secondary ${hostname()} page transfers: ${JSON.stringify(stats)}`);
  } finally {
    clearInterval(telemetry);
    for (const server of listeners) if (server.listening) server.close();
  }
} else {
  const [control, paging] = await Promise.all(paths.map(async path => {
    const socket = connect(path);
    await once(socket, "connect");
    return socket;
  }));
  let disk;
  try {
    if (rspackDisk) {
      const { ClusterFileDisk } = await import("../../federation/cluster-disk.mjs");
      disk = new ClusterFileDisk(resolve(rspackDisk));
    }
    const disks = disk ? [disk] : undefined;
    const bootStart = performance.now();
    const vm = await bootNodeMachine(manifest, {
      cluster: { disks, primaryCpus, residencyAffinity: process.env.PAGER_RESIDENCY_AFFINITY === "1", jit: process.env.PAGER_GUEST_JIT === "1", policy, modelPath, numa: process.env.PAGER_NUMA === "1", peer: { control, paging }, attach, onOutput: bytes => process.stderr.write(bytes), bootTimeoutMs: Number(process.env.UNKERNEL_BOOT_TIMEOUT_MS ?? 240_000) }, cpus, memoryMiB: Number(memorySize),
    });
    try {
      const online = await checkSparkGuest(vm);
      console.log(`Online vCPUs: ${online}`);
      const bootMs = performance.now() - bootStart;
      if (benchmark) {
        await measureLocality(vm, await readFile(workload), bootMs, readAhead);
      } else {
        const counters = trackPageTransfers(vm.cluster.pager);
        let started = bootStart;
        function checkpoint(phase, extra) {
          if (!measureProof) return;
          const delta = counters();
          assert.equal(delta.compression, compression);
          const end = performance.now();
          console.log("PROOF", JSON.stringify({ phase, ...extra, timeMs: Date.now(), wallMs: end - started, policy,
            model: vm.cluster.model, primaryJit: rspackDisk ? vm.stats().jit : undefined, primaryCpus: vm.cluster.primaryCpus, remoteCpus: vm.cluster.remoteCpus, ...delta }));
          started = end;
        }
        checkpoint("boot");
        if (rspackDisk) {
          const { measureRspack } = await import("./rspack-learning.mjs");
          await measureRspack(vm, checkpoint);
        } else if (process.env.PAGER_COMPILER === "1") {
          const { measureCompiler } = await import("./compiler-learning.mjs");
          await measureCompiler(vm, workload, checkpoint);
        } else {
          await vm.mount("/proof", { threads: new Uint8Array(await readFile(workload)) }, { readOnly: true });
          const copy = await vm.exec("sh", ["-ec", "cp /proof/threads /tmp/threads && chmod 700 /tmp/threads"]);
          assert.equal(copy.exitCode, 0, JSON.stringify(copy));
          checkpoint("setup");
          const result = await vm.exec("/tmp/threads", []);
          assert.equal(result.exitCode, 0, JSON.stringify(result));
          console.log(`Primary ${hostname()}, secondary ${vm.cluster.remoteHost}: ${result.stdout.trim()}`);
          checkpoint("command");
        }
        console.log(`Primary page transfers: ${JSON.stringify(vm.cluster.pager.stats())}`);
      }
    } finally {
      await vm.stop();
    }
  } finally {
    clearInterval(telemetry);
    disk?.close();
    control.destroy();
    paging.destroy();
  }
}
