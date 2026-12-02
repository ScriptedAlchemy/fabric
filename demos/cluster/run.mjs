import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { measureLocality, trackPageTransfers } from "./measure.mjs";
import { bootNodeMachine, joinNodeMachine } from "../../federation/node.mjs";

const [role, socketDir, manifestPath, addonPath, workload, cpuCount = "2", memorySize = "128"] = process.argv.slice(2);
if (!["primary", "secondary"].includes(role) || !socketDir || !manifestPath || !addonPath ||
    (role === "primary" && !workload)) {
  throw new Error("Expected primary|secondary SOCKET_DIR MANIFEST NATIVE_ADDON [GUEST_EXECUTABLE]");
}
const dir = await stat(socketDir);
assert.ok(dir.isDirectory() && dir.uid === process.getuid() && (dir.mode & 0o077) === 0,
  "Use a private socket directory owned by the current user");
const manifest = /^https?:\/\//.test(manifestPath) ? new URL(manifestPath) : pathToFileURL(resolve(manifestPath));
const { attach: attachNative } = createRequire(import.meta.url)(resolve(addonPath));
const benchmark = process.env.PAGER_BENCH === "1";
const contextual = process.env.PAGER_CONTEXT === "1";
const learned = contextual || process.env.PAGER_LEARNED === "1";
const window = Number(process.env.PAGER_WINDOW ?? 2);
const readAhead = learned || process.env.PAGER_READ_AHEAD === "1";
const compression = process.env.PAGER_COMPRESSION === "1";
const measureProof = process.env.PAGER_MEASURE_PROOF === "1";
const attach = (memory, fd, primary) => {
  const options = [readAhead, benchmark || measureProof, compression];
  if (learned || window !== 2) options.push(learned);
  if (contextual || window !== 2) options.push(window);
  if (contextual) options.push(true);
  return attachNative(memory, fd, primary, ...options);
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
    const pager = await joinNodeMachine(manifest, { control, paging, attach, maxMemoryMiB: Number(workload ?? 256) });
    console.log(`Secondary ${hostname()} page transfers: ${JSON.stringify(pager.stats())}`);
  } finally {
    for (const server of listeners) if (server.listening) server.close();
  }
} else {
  const [control, paging] = await Promise.all(paths.map(async path => {
    const socket = connect(path);
    await once(socket, "connect");
    return socket;
  }));
  try {
    const bootStart = performance.now();
    const vm = await bootNodeMachine(manifest, {
      cluster: { numa: process.env.PAGER_NUMA === "1", peer: { control, paging }, attach, onOutput: bytes => process.stderr.write(bytes), bootTimeoutMs: Number(process.env.UNKERNEL_BOOT_TIMEOUT_MS ?? 240_000) }, cpus: Number(cpuCount), memoryMiB: Number(memorySize),
    });
    try {
      const bootMs = performance.now() - bootStart;
      if (benchmark) {
        await measureLocality(vm, await readFile(workload), bootMs, readAhead);
      } else {
        const counters = trackPageTransfers(vm.cluster.pager);
        let started = bootStart;
        function checkpoint(phase) {
          if (!measureProof) return;
          const delta = counters();
          assert.equal(delta.compression, compression);
          const end = performance.now();
          console.log("PROOF", JSON.stringify({ phase, wallMs: end - started, readAhead, learned, contextual, window,
            primaryCpus: vm.cluster.primaryCpus, remoteCpus: vm.cluster.remoteCpus, ...delta }));
          started = end;
        }
        checkpoint("boot");
        console.log(`Online vCPUs: ${(await vm.exec("cat", ["/sys/devices/system/cpu/online"])).stdout.trim()}`);
        await vm.mount("/proof", { threads: new Uint8Array(await readFile(workload)) }, { readOnly: true });
        const copy = await vm.exec("sh", ["-ec", "cp /proof/threads /tmp/threads && chmod 700 /tmp/threads"]);
        assert.equal(copy.exitCode, 0, JSON.stringify(copy));
        checkpoint("setup");
        const result = await vm.exec("/tmp/threads", []);
        assert.equal(result.exitCode, 0, JSON.stringify(result));
        console.log(`Primary ${hostname()}, secondary ${vm.cluster.remoteHost}: ${result.stdout.trim()}`);
        checkpoint("command");
        console.log(`Primary page transfers: ${JSON.stringify(vm.cluster.pager.stats())}`);
      }
    } finally {
      await vm.stop();
    }
  } finally {
    control.destroy();
    paging.destroy();
  }
}
