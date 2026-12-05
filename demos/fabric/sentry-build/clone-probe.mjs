import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

const locales = "src/sentry/locale";
const catalogs = readdirSync(locales, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name === "django.po")
  .map(entry => join(entry.parentPath, entry.name)).sort()
  .map(file => readFileSync(file));
assert.equal(catalogs.length, 44);
const bytes = catalogs.reduce((count, file) => count + file.length, 0);
const worker = new Worker(`
  const { parentPort } = require("node:worker_threads");
  parentPort.on("message", buffer => parentPort.postMessage(buffer.byteLength));
`, { eval: true });

try {
  await once(worker, "online");
  worker.postMessage(new ArrayBuffer(1));
  assert.deepEqual(await once(worker, "message"), [1]);
  for (const mode of ["clone", "transfer", "transfer", "clone", "clone", "transfer"]) {
    const buffers = catalogs.map(file => Uint8Array.from(file).buffer);
    const started = performance.now();
    const completed = new Promise((resolve, reject) => {
      let remaining = buffers.length;
      let received = 0;
      worker.once("error", reject);
      const acknowledge = length => {
        received += length;
        if (--remaining) return;
        worker.off("message", acknowledge);
        worker.off("error", reject);
        resolve(received);
      };
      worker.on("message", acknowledge);
      for (const buffer of buffers) worker.postMessage(buffer, mode === "transfer" ? [buffer] : []);
    });
    assert.equal(await completed, bytes);
    console.log("FABRIC_CLONE_PROBE " + JSON.stringify({ mode, bytes, messages: buffers.length,
      elapsedMs: performance.now() - started }));
  }
} finally {
  await worker.terminate();
}
