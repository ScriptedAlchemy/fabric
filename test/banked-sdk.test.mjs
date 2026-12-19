import "./private-home.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { BlockHost } from "../third_party/unkernel/js/core/block.ts";
import { bankPages, registerMemoryBanks } from "../third_party/unkernel/js/core/guest-memory.ts";
import { Kernel } from "../third_party/unkernel/js/core/kernel.ts";
import { JitHost } from "../third_party/unkernel/js/core/jit.ts";
import { loadKernelModule } from "../third_party/unkernel/js/core/load.ts";

const source = readFileSync(new URL("./fixtures/banked-memory.wasm", import.meta.url));
const page = 65536;
const boundary = 16384 * 1048576;

test("SDK banking follows requested MiB, including a partial final bank", async () => {
  assert.deepEqual(bankPages(16384), [262144]);
  assert.deepEqual(bankPages(16384 + 1 / 16), [262144, 1]);
  const original = await loadKernelModule(source, { memoryMiB: 16384 });
  assert.equal(WebAssembly.Module.customSections(original, "unkernel.banks").length, 0);

  const memoryMiB = 16384 + 2 / 16;
  const module = await loadKernelModule(new Response(gzipSync(source)), { memoryMiB });
  const banks = Kernel.newMemoryBanks({ memoryMiB, memory64: true, shared: true });
  assert.deepEqual(banks.map(b => b.buffer.byteLength), [boundary, 2 * page]);
  assert.equal(await loadKernelModule(module, { memoryMiB }), module);
  await assert.rejects(loadKernelModule(module, { memoryMiB: 16384 + 1 / 16 }), /bank layout/);
  await assert.rejects(loadKernelModule(original, { memoryMiB }), /kernel bytes/);
  assert.throws(() => Kernel.newMemoryBanks({ memoryMiB, memory64: false }), /memory64/);
});

function smallRam() {
  return registerMemoryBanks([Kernel.newMemory(2, true, true), Kernel.newMemory(1, true, true)]);
}

test("block reads write through both banks and read request descriptors at high guest addresses", () => {
  const ram = smallRam(), start = 2 * page - 5, request = 2 * page + 32;
  const data = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const disk = { size: 512, read(off, views) {
    assert.equal(off, 0);
    assert.deepEqual(views.map(v => v.length), [5, 3]);
    views[0].set(data.subarray(0, 5));
    views[1].set(data.subarray(5));
  } };
  const h = new BlockHost({ ram }, [disk]);
  ram.updateData(request, 48, dv => {
    dv.setBigUint64(16, 8n, true);
    dv.setUint32(24, 1, true);
    dv.setBigUint64(32, BigInt(start), true);
    dv.setBigUint64(40, 8n, true);
  });
  assert.equal(h.submit(BigInt(request)), 0);
  assert.deepEqual(ram.read(start, 8), data);
  assert.equal(new Uint8Array(ram.banks[1].buffer)[0], 6);
  assert.throws(() => ram.write(ram.byteLength - 1, data), RangeError);
});

test("a JIT module emitted across banks reads a high guest address", () => {
  // (module (import "env" "memory" (memory i64 0 5 shared))
  //   (func (export "f") (param i64) (result i64) local.get 0 i64.load))
  const code = Uint8Array.of(0,97,115,109,1,0,0,0,1,6,1,96,1,126,1,126,
    2,16,1,3,101,110,118,6,109,101,109,111,114,121,2,7,0,5,
    3,2,1,0,7,5,1,1,102,0,0,10,9,1,7,0,32,0,41,3,0,11);
  const ram = smallRam(), at = 2 * page - 15, ptr = 2 * page + 240;
  ram.write(at, code);
  ram.updateData(ptr, 8, dv => dv.setBigInt64(0, 0x123456789abcdefn, true));
  const table = new WebAssembly.Table({ element: "anyfunc", initial: 2 });
  table.set(1, new WebAssembly.Instance(new WebAssembly.Module(code), { env: { memory: ram.banks[0] } }).exports.f);
  const jit = new JitHost({ memory: () => ram.banks[0], memory64: () => true });
  jit.attach({ __indirect_function_table: table });
  assert.equal(jit.compile(at, code.length, 1), 0);
  assert.equal(table.get(1)(BigInt(ptr)), 0x123456789abcdefn);
});
