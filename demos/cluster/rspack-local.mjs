import assert from "node:assert/strict";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "../../federation/node.mjs";
import { measureRspack } from "./rspack-learning.mjs";

const [manifest, disk, memory = "2560"] = process.argv.slice(2);
if (!manifest || !disk) throw new Error("Expected a Node remote manifest and an idle Rspack build disk, optionally followed by memory in MiB");
const entry = URL.canParse(manifest) ? manifest : pathToFileURL(resolve(manifest)).href;
const federation = createInstance({
  name: "rspack_build_host",
  remotes: [{ name: "unkernel_remote", entry, type: "script" }],
  plugins: [nodeRemotes()],
});
const machine = await federation.loadRemote("unkernel_remote/machine");
const cpus = availableParallelism();
const vm = await machine.boot({ cpus, memoryMiB: Number(memory), jit: true, disks: [{ kind: "file", path: resolve(disk) }] });
try {
  const { stdout, exitCode } = await vm.exec("cat", ["/sys/devices/system/cpu/online"]);
  assert.equal(exitCode, 0);
  const online = stdout.trim();
  assert.equal(online, cpus === 1 ? "0" : `0-${cpus - 1}`, `The kernel exposed ${online} for ${cpus} requested vCPUs`);
  console.log("GUEST", JSON.stringify({ cpus, online, memoryMiB: Number(memory), cargoJobs: process.env.CARGO_BUILD_JOBS ?? "auto" }));
  let start = performance.now();
  await measureRspack(vm, phase => {
    const now = performance.now();
    console.log("PHASE", JSON.stringify({ phase, wallMs: now - start }));
    start = now;
  });
} finally {
  await vm.stop();
}
