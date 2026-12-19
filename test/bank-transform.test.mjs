import "./private-home.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { bankModuleBytes } from "../third_party/unkernel/js/core/bank-transform.ts";

// wat2wasm --enable-all test/fixtures/banked-memory.wat -o test/fixtures/banked-memory.wasm
const input = readFileSync(new URL("./fixtures/banked-memory.wasm", import.meta.url));
const boundary = 2 * 65536;
const layout = [2, 2, 1];
function memory(pages, shared = true) {
  return new WebAssembly.Memory({ address: "i64", initial: BigInt(pages), maximum: BigInt(pages), shared });
}

function instantiate() {
  const banks = layout.map(pages => memory(pages));
  const imports = { env: { memory: banks[0] }, unkernel_banks: { 1: banks[1], 2: banks[2], scratch: memory(1, false) } };
  const mod = new WebAssembly.Module(bankModuleBytes(input, layout));
  const guest = new WebAssembly.Instance(mod, imports).exports;
  const contiguous = memory(5);
  const ref = new WebAssembly.Instance(new WebAssembly.Module(input), { env: { memory: contiguous } }).exports;
  const compareBytes = () => assert.deepEqual(Buffer.concat(banks.map(bank => Buffer.from(bank.buffer))), Buffer.from(contiguous.buffer));
  const both = (fn, ...args) => assert.deepEqual(guest[fn](...args), ref[fn](...args));
  const bothTrap = (fn, ...args) => {
    for (const exports of [ref, guest]) assert.throws(() => exports[fn](...args), WebAssembly.RuntimeError);
    compareBytes();
  };
  return { mod, banks, contiguous, guest, compareBytes, both, bothTrap };
}

test("banked start and active data preserve ordering and remap subsequent passive segments", () => {
  const { mod, compareBytes, both, bothTrap } = instantiate();
  assert.deepEqual(Array.from(new Uint32Array(WebAssembly.Module.customSections(mod, "unkernel.banks")[0])), layout);
  compareBytes();
  both("init", BigInt(boundary * 2 - 1), 2, 8);
  compareBytes();
  bothTrap("init", BigInt(boundary - 2), 11, 8);
  bothTrap("init", 0n, -2, 3);
  bothTrap("init", 327677n, 0, 4);
  both("dropData");
  both("init", 327680n, 0, 0);
  bothTrap("init", 0n, 0, 1);
  bothTrap("init", 0n, 1, 0);
});

test("scalar, unaligned SIMD and lane operations match contiguous memory64 at either boundary", () => {
  const { banks, contiguous, both, bothTrap, compareBytes } = instantiate();
  for (const end of [boundary, boundary * 2]) {
    for (let i = 1; i <= 16; i++) {
      const ptr = BigInt(end - i);
      both("set64", ptr - 3n, -0x456789ab987654n);
      both("get64", ptr - 3n);
      both("getSigned", ptr);
      // Copy a noncanonical NaN payload through typed floating-point locals.
      both("set64", ptr + 100n, 0x7ff800123456789an);
      both("copyF64", ptr, ptr + 103n);
      both("copyF64", ptr + 20n, ptr);
      both("vec", ptr, ptr + 16n);
      both("vec", ptr + 20n, ptr);
      both("lane", ptr, ptr + 13n);
      both("lane", ptr + 2n, ptr);
      compareBytes();
    }
  }
  both("size");
  both("grow", 0n);
  both("grow", 1n);
  for (const ptr of [-1n, 0n, 1n, 123456n]) bothTrap("overflow", ptr);
  bothTrap("set64", 327670n, 123n);
  bothTrap("vec", 327668n, 2n);
  bothTrap("lane", 100n, 327679n);
  assert.equal(banks[2].buffer.byteLength, contiguous.buffer.byteLength - 2 * boundary);
});

test("atomic waits, compare-and-exchange and read-modify-write target their native shared bank", () => {
  const { both, bothTrap, compareBytes, banks } = instantiate();
  for (const addr of [0n, BigInt(boundary), BigInt(2 * boundary)]) {
    both("add", addr + 64n, 123n);
    both("cas", addr + 64n, 123, 456);
    assert.equal(Atomics.load(new Int32Array(banks[Number(addr) / boundary].buffer, 64, 1), 0), 456);
    both("wait32", addr + 64n, 456);
    both("wait32", addr + 64n, 0);
    both("notify", addr + 64n);
    compareBytes();
  }
  bothTrap("add", BigInt(boundary - 1), 1n);
});

test("bulk memory across several banks obeys memmove ordering and traps before writing", () => {
  const { banks, contiguous, both, bothTrap, compareBytes } = instantiate();
  let at = 0;
  for (const bank of banks) {
    const bytes = new Uint8Array(bank.buffer);
    for (let i = 0; i < bytes.length; i++) bytes[i] = ((i + at) * 19 + ((i + at) >> 6)) % 251;
    new Uint8Array(contiguous.buffer).set(bytes, at);
    at += bytes.length;
  }
  for (const args of [[2, 1, 300000], [0, 32768, 280000], [123456, 123456, 200000], [200000, 32100, 123456],
    [312, 67000, 64000], [327680, 0, 0], [327680, 327680, 0]]) {
    both("copy", ...args.map(BigInt));
    compareBytes();
  }
  both("fill", 50000n, 456, 211111n);
  compareBytes();
  bothTrap("copy", 100n, 120000n, 250000n);
  bothTrap("copy", 230000n, 0n, 120000n);
  bothTrap("fill", 1000n, 77, 327680n);
  bothTrap("fill", 327681n, 0, 0n);
});

test("a 64-bit effective address selects the correct bank beyond 16 and 32 GiB", () => {
  const sizes = [262144, 262144, 17];
  const banks = sizes.map(pages => memory(pages));
  const guest = new WebAssembly.Instance(new WebAssembly.Module(bankModuleBytes(input, sizes)), {
    env: { memory: banks[0] }, unkernel_banks: { 1: banks[1], 2: banks[2], scratch: memory(1, false) },
  }).exports;
  for (const index of [1, 2]) {
    const end = BigInt(index) << 34n;
    guest.set64(end - 5n, 0x1122334455667788n);
    assert.equal(guest.get64(end - 5n), 0x1122334455667788n);
    assert.deepEqual([...new Uint8Array(banks[index - 1].buffer, 2 ** 34 - 2, 2)], [0x88, 0x77]);
    assert.deepEqual([...new Uint8Array(banks[index].buffer, 0, 6)], [0x66, 0x55, 0x44, 0x33, 0x22, 0x11]);
    assert.equal(guest.add(end + 64n, 21n), 0n);
    assert.equal(Atomics.load(new BigInt64Array(banks[index].buffer, 64, 1), 0), 21n);
  }
  assert.equal(guest.size(), 524305n);
  assert.throws(() => guest.get64(guest.size() * 65536n - 10n), WebAssembly.RuntimeError);
});
