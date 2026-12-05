import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";

test("a remote interrupt wakes a vCPU while its host event loop is blocked", async () => {
  const words = new Int32Array(new SharedArrayBuffer(32));
  const worker = new Worker(new URL("../lab/federation/fabric/irq-worker.cjs", import.meta.url), {
    workerData: { buffer: words.buffer, slots: [4], irqWord0: 12 },
  });
  try {
    Atomics.store(words, 1, 24);
    for (const index of [3, 6]) {
      Atomics.store(words, index, 1);
      assert.equal(Atomics.wait(words, index, 1, 5000), "ok");
      Atomics.store(words, index, 0);
    }
  } finally { await worker.terminate(); }
});
