import assert from "node:assert/strict";
import { workerData } from "node:worker_threads";
import { createInstance } from "@module-federation/enhanced/runtime";
import { loadNodeRemote } from "@fabric/client/node";
import { sharedMemoryPlugin } from "@fabric/guest/shared-memory";

const { buffer, manifest, iterations } = workerData;
const name = "memory/testingtesting";
const runtime = createInstance({
  name: "unkernel_memory_consumer",
  plugins: [sharedMemoryPlugin({ [name]: new Int32Array(buffer, Int32Array.BYTES_PER_ELEMENT, 1) })],
});

const factory = await runtime.loadShare(name);
assert.equal(typeof factory, "function");
const region = factory();
assert.equal(region.buffer, buffer);

const remote = await loadNodeRemote(manifest, "sharedMemory");
const view = remote.int32View(region);
for (let index = 0; index < iterations; index++) {
  Atomics.add(view, 0, 1);
}
