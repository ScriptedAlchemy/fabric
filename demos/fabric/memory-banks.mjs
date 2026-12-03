// node demos/fabric/memory-banks.mjs [total GiB] [bank GiB]; requires WABT's wat2wasm.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { isMainThread, Worker, workerData } from "node:worker_threads";

function exercise({ module, banks, offsets, repetitions }) {
  const { increment } = new WebAssembly.Instance(module, { ram: Object.fromEntries(banks.entries()) }).exports;
  for (let n = 0; n < repetitions; n++) {
    for (const address of offsets) increment(address);
  }
}

if (!isMainThread) {
  exercise(workerData);
} else {
  const [totalGiB = 256, bankGiB = 16] = process.argv.slice(2).map(Number);
  for (const size of [totalGiB, bankGiB]) assert.ok(Number.isSafeInteger(size) && size > 0, "Expected positive whole GiB");
  const count = Math.ceil(totalGiB / bankGiB);
  const sizes = Array.from({ length: count }, (_, i) => Math.min(bankGiB, totalGiB - i * bankGiB));
  const gib = 1n << 30n;
  const bankBytes = BigInt(bankGiB) * gib;
  const imports = sizes.map((size, i) => {
    const pages = BigInt(size) * gib / 65536n;
    return `(import "ram" "${i}" (memory $m${i} i64 ${pages} ${pages} shared))`;
  });
  function access(first, end) {
    if (end === first + 1) {
      return `(i64.atomic.rmw.add ${first} (i64.sub (local.get $address) (i64.const ${BigInt(first) * bankBytes})) (i64.const 1))`;
    }
    const mid = first + Math.floor((end - first) / 2);
    return `(if (result i64) (i64.lt_u (local.get $address) (i64.const ${BigInt(mid) * bankBytes}))
      (then ${access(first, mid)}) (else ${access(mid, end)}))`;
  }
  const wat = `(module ${imports.join("\n")}
    (func (export "increment") (param $address i64) (result i64) ${access(0, count)}))`;
  const module = new WebAssembly.Module(execFileSync("wat2wasm", ["--enable-threads", "-", "-o", "-"], { input: wat }));
  const banks = sizes.map(size => {
    const pages = BigInt(size) * gib / 65536n;
    return new WebAssembly.Memory({ address: "i64", shared: true, initial: pages, maximum: pages });
  });

  const offsets = sizes.flatMap((size, i) => {
    const base = BigInt(i) * bankBytes;
    return [base, base + BigInt(size) * gib - 8n];
  });
  const words = offsets.map(address => new BigInt64Array(banks[Number(address / bankBytes)].buffer, Number(address % bankBytes), 1));
  words.forEach((word, i) => Atomics.store(word, 0, BigInt(i) << 32n));
  const repetitions = 256;
  const work = { module, banks, offsets, repetitions };
  const worker = new Worker(new URL(import.meta.url), { workerData: work });
  const completion = once(worker, "exit");
  exercise(work);
  assert.deepEqual(await completion, [0]);
  words.forEach((word, i) => assert.equal(Atomics.load(word, 0), (BigInt(i) << 32n) + BigInt(2 * repetitions)));
  const { increment } = new WebAssembly.Instance(module, { ram: Object.fromEntries(banks.entries()) }).exports;
  assert.throws(() => increment(BigInt(totalGiB) * gib), WebAssembly.RuntimeError);
  assert.throws(() => increment(bankBytes - 1n), WebAssembly.RuntimeError);
  console.log(JSON.stringify({ node: process.version, totalGiB, bankGiB, banks: count, highestAddress: String(offsets.at(-1)),
    distinctWordsVerified: words.length, atomicAdds: 2 * repetitions * words.length, guestBooted: false }));
}
