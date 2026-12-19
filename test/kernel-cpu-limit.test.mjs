import "./private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { bundle } from "../third_party/unkernel/kernel/tools/bundle.mjs";
import { kernelCpuLimit } from "../third_party/unkernel/js/core/cpu.ts";
import { snapshotCpuMismatch } from "../third_party/unkernel/js/core/snapshot.ts";

test("SMP boot and restore use the bundled CPU limit, including above 16", () => {
  const emptyWasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
  const fromConfig = smpCpus => kernelCpuLimit(new WebAssembly.Module(bundle(emptyWasm, Buffer.alloc(0), { smpCpus }).bytes));
  assert.equal(fromConfig(undefined), 16);
  assert.equal(fromConfig(256), 256);
  assert.throws(() => fromConfig(0), /Invalid SMP CPU limit/);
  assert.equal(snapshotCpuMismatch({ cpus: 40 }, 40, fromConfig(256)), null);
  assert.equal(snapshotCpuMismatch({ cpus: 40 }, 20, fromConfig(256)), "the snapshot has 40 CPUs, this machine has 20");
  assert.equal(snapshotCpuMismatch({ cpus: 40 }, 40, fromConfig(undefined)), "the snapshot has 40 CPUs, this machine has 16");
  assert.equal(snapshotCpuMismatch({ cpus: 16 }, 20, fromConfig(undefined)), null);
});
