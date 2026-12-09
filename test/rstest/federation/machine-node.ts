/// <reference path="./machine.d.ts" />
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { getInstance } from "@module-federation/enhanced/runtime";
import { bootNodeMachine } from "@fabric/client/node";
import { remoteBuild } from "./build.ts";

export async function checkMachine(manifest: URL, load: () => Promise<typeof import("unkernel_remote/machine")>) {
  const { path } = remoteBuild();
  process.env.XDG_CACHE_HOME = join(path, `cache-${process.pid}`);
  const runtimeImports = registerHooks({
    resolve(specifier, context, nextResolve) {
      assert.ok(!/^unkernel(?:\/|$)/.test(specifier), "The remote must bundle its SDK");
      return nextResolve(specifier, context);
    },
  });
  try {
    const guest = await bootNodeMachine(manifest);
    try {
      const result = await guest.exec("uname", ["-sm"]);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.stdout, "Linux aarch64\n");
    } finally {
      await guest.stop();
    }

    const federation = getInstance(instance => instance.name === "fabric_rstest");
    assert.ok(federation, "the bundled Federation host initialized in this fork");
    federation.registerRemotes([{ name: "unkernel_remote", entry: manifest.href, type: "script" }], { force: true });
    const machine = await load();
    assert.equal(Reflect.get(machine, "join"), undefined);
    const capabilities = await machine.capabilities();
    for (const removed of ["coherentPaging", "userfaultfd", "pager", "lz4", "rdma", "metal", "quic"]) {
      assert.equal(Reflect.get(capabilities, removed), undefined, removed);
    }

    const ranLarge = manifest.protocol === "http:" && existsSync(join(path, "node/unkernel-memory64.wasm"))
      && (capabilities.sharedMemory64LimitMiB ?? 0) >= 16384;
    if (ranLarge) {
      const large = await machine.run("sh", ["-ec", "nproc; grep MemTotal /proc/meminfo"], { cpus: 2, memoryMiB: 18432 });
      assert.equal(large.exitCode, 0, large.stderr);
      const match = /^2\nMemTotal:\s+(\d+) kB/m.exec(large.stdout);
      assert.ok(match && Number(match[1]) > 16 * 1024 ** 2, large.stdout);
    }

    const result = await machine.run("sh", ["-c", "grep -c processor /proc/cpuinfo"], { cpus: 2, memoryMiB: 128 });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, "2\n");
    assert.equal(result.placement.mode, "local");
    assert.deepEqual(result.placement.hosts[0]?.cpus, [0, 1]);
    const kernel = new WebAssembly.Module(await readFile(join(path, "node/unkernel.wasm")));
    const hasPatch = WebAssembly.Module.customSections(kernel, "unkernel.kernel.smp.kwpatch").length !== 0;
    return { smpAsset: hasPatch ? "unkernel-smp.wasm.gz" : "unkernel.wasm", ranLarge };
  } finally {
    runtimeImports.deregister();
  }
}
