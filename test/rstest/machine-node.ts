/// <reference path="./machine.d.ts" />
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getInstance } from "@module-federation/enhanced/runtime";

export async function checkMachine(entry: string) {
  const directory = process.env.FABRIC_RSTEST_DIRECTORY;
  assert.ok(directory);
  process.env.XDG_CACHE_HOME = join(directory, `cache-${process.pid}`);
  const federation = getInstance(instance => instance.name === "fabric_rstest");
  assert.ok(federation, "the bundled Federation host initialized in this fork");
  federation.registerRemotes([{ name: "unkernel_remote", entry, type: "script" }], { force: true });

  const machine = await import("unkernel_remote/machine");
  assert.ok(!("join" in machine));
  const capabilities = await machine.capabilities();
  for (const removed of ["coherentPaging", "userfaultfd", "pager", "lz4", "rdma", "metal", "quic"]) {
    assert.ok(!(removed in capabilities), removed);
  }
  const guest = await machine.boot({ cpus: 1, memoryMiB: 128 });
  try {
    const result = await guest.exec("uname", ["-sm"]);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, "Linux aarch64\n");
  } finally {
    await guest.stop();
  }

  const result = await machine.run("sh", ["-c", "grep -c processor /proc/cpuinfo"], { cpus: 2, memoryMiB: 128 });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, "2\n");
  assert.equal(result.placement.mode, "local");
  assert.deepEqual(result.placement.hosts[0]?.cpus, [0, 1]);

  if (entry.startsWith("http:") && existsSync(join(directory, "node/unkernel-memory64.wasm"))
      && (capabilities.sharedMemory64LimitMiB ?? 0) >= 16384) {
    const large = await machine.run("sh", ["-ec", "nproc; grep MemTotal /proc/meminfo"], { cpus: 2, memoryMiB: 18432 });
    assert.equal(large.exitCode, 0, large.stderr);
    const match = /^2\nMemTotal:\s+(\d+) kB/m.exec(large.stdout);
    assert.ok(match && Number(match[1]) > 16 * 1024 ** 2, large.stdout);
  }
}
