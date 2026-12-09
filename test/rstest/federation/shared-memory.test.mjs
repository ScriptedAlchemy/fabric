import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { test } from "@rstest/core";
import { skipReason } from "../capability-test.ts";
import { kernelMissing, remoteBuild } from "./build.ts";

test.skipIf(Boolean(kernelMissing))("disk and HTTP workers update the same shared memory region", skipReason(kernelMissing), async () => {
  const { disk, http } = remoteBuild();
  const wasm = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  const memory = new Int32Array(wasm.buffer, 0, 3);
  memory.set([123, 0, 456]);
  const iterations = 25_000;
  const entry = new URL("./shared-memory-worker.mjs", import.meta.url);
  const workers = [http, disk].map(manifest => new Worker(
    entry,
    { workerData: { buffer: memory.buffer, manifest: manifest.href, iterations } },
  ));
  try {
    await Promise.all(workers.map(async worker => {
      const [code] = await once(worker, "exit");
      assert.equal(code, 0);
    }));
    assert.deepEqual([...memory], [123, 2 * iterations, 456]);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
});
