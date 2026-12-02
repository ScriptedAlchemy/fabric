import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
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
const { attach } = createRequire(import.meta.url)(resolve(addonPath));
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
    const vm = await bootNodeMachine(manifest, {
      cluster: { peer: { control, paging }, attach, onOutput: bytes => process.stderr.write(bytes), bootTimeoutMs: 240_000 }, cpus: Number(cpuCount), memoryMiB: Number(memorySize),
    });
    try {
      console.log(`Online vCPUs: ${(await vm.exec("cat", ["/sys/devices/system/cpu/online"])).stdout.trim()}`);
      await vm.mount("/proof", { threads: new Uint8Array(await readFile(workload)) }, { readOnly: true });
      const result = await vm.exec("sh", ["-ec",
        "cp /proof/threads /tmp/threads && chmod 700 /tmp/threads && /tmp/threads"]);
      assert.equal(result.exitCode, 0, JSON.stringify(result));
      console.log(`Primary ${hostname()}, secondary ${vm.cluster.remoteHost}: ${result.stdout.trim()}`);
      console.log(`Primary page transfers: ${JSON.stringify(vm.cluster.pager.stats())}`);
    } finally {
      await vm.stop();
    }
  } finally {
    control.destroy();
    paging.destroy();
  }
}
