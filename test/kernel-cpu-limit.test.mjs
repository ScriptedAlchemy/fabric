import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { bundle } from "../third_party/unkernel/kernel/tools/bundle.mjs";
import { kernelCpuLimit } from "../third_party/unkernel/js/core/cpu.ts";
import { fabricMemoryShape, minimumFabricMemoryMiB } from "../federation/fabric/kernel-info.mjs";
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

test("bundle records its linker reservations and preflight sizes each member's CPU grant", async t => {
  const tmp = await mkdtemp(join(tmpdir(), "uk-fabric-shape-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const file = join(tmp, "test.wasm");
  const bytes = [0, 97, 115, 109, 1, 0, 0, 0, 6, 11, 2, 0x7f, 0, 0x41, 10, 0x0b, 0x7f, 0, 0x41, 20, 0x0b];
  const exports = [2];
  for (const [index, name] of ["_end", "__wasm_init_memory_flag"].entries()) {
    exports.push(name.length, ...Buffer.from(name), 3, index);
  }
  bytes.push(7, exports.length, ...exports);
  const section = Buffer.from("unkernel.initrd");
  bytes.push(0, section.length + 2, section.length, ...section, 0);
  const raw = Buffer.from(bytes);
  assert.equal(fabricMemoryShape(raw), undefined);
  await writeFile(file, raw);
  execFileSync(process.execPath, [new URL("../scripts/bundle-fabric-memory.mjs", import.meta.url).pathname, file]);
  const image = await readFile(file), shape = fabricMemoryShape(image);
  assert.deepEqual(fabricMemoryShape(new WebAssembly.Module(image)), shape);
  assert.deepEqual(shape, { sectionBytes: 16 * 1048576, lowReservedBytes: 4096, initrdReservedBytes: 4096, secondaryCpuBytes: 9 * 1048576 });
  assert.equal(minimumFabricMemoryMiB(shape, [1, 1, 1]), 65);
  assert.equal(minimumFabricMemoryMiB(shape, [2, 2, 1]), 81);
  assert.throws(() => minimumFabricMemoryMiB(shape, [1, 0]), /CPU grants/);
});
