// Run through scripts/fabric-launch.mjs with --program demos/fabric/page-latency.mjs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { loadAddon } from "../../federation/fabric/native.mjs";
import { openPeer } from "../../federation/fabric/transport.mjs";
import { stdioExchange } from "./exchange.mjs";

const [role, encoded] = process.argv.slice(2);
const spec = JSON.parse(Buffer.from(encoded, "base64"));
const primary = role === "primary";
const base = pathToFileURL(resolve(spec.dist ?? "dist", "node") + "/");
const { exports: addon } = await loadAddon("pager", { base });
const { pageSize: pageBytes } = addon.probe();
const count = spec.pages ?? 2048;
assert.ok(Number.isSafeInteger(count) && count > 0);
const wasmPages = Math.ceil(count * pageBytes / 65536);
const memory = new WebAssembly.Memory({ initial: wasmPages, maximum: wasmPages, shared: true });
const words = new Int32Array(memory.buffer);
const stride = pageBytes / words.BYTES_PER_ELEMENT;
const order = Array.from({ length: count }, (_, i) => i);
let seed = 17;
for (let i = count - 1; i > 0; i--) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  const j = seed % (i + 1);
  [order[i], order[j]] = [order[j], order[i]];
}
const payload = spec.payload ?? "compressible";
assert.ok(["compressible", "random"].includes(payload));
if (primary) {
  if (payload === "random") {
    for (let i = 0; i < words.length; ++i) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      words[i] = seed;
    }
  }
  for (const page of order) words[page * stride] = page + 1;
}
const digest = () => createHash("sha256").update(new Uint8Array(memory.buffer)).digest("hex");
const original = primary ? digest() : undefined;
const peer = await openPeer(role, { ...spec.transport, exchange: stdioExchange() }, { base });
assert.equal(peer.kind, "rdma");
peer.paging.pause();
peer.paging._handle.readStop();
const lines = createInterface({ input: peer.control })[Symbol.asyncIterator]();
async function barrier(name) {
  peer.control.write(name + "\n");
  assert.equal((await lines.next()).value, name);
}
async function measure(name, operation) {
  const samples = [];
  const before = pager.stats();
  for (const page of order) {
    const start = process.hrtime.bigint();
    const value = operation(page);
    samples.push(Number(process.hrtime.bigint() - start) / 1000);
    assert.equal(value, page + 1);
  }
  // UFFD can wake the application just before the pager records the final grant.
  let after = pager.stats();
  const deadline = performance.now() + 1000;
  while ((after.waited < before.waited + count ||
      (name === "read" && after.compressedReceived + after.rawReceived < count)) && performance.now() < deadline) {
    await setImmediate();
    after = pager.stats();
  }
  const waited = after.waited - before.waited;
  assert.equal(waited, count);
  assert.equal(after.prefetched, 0);
  assert.equal(after.compressionNegotiated, true);
  assert.equal(after.compressedReceived - before.compressedReceived, name === "read" && payload === "compressible" ? count : 0);
  assert.equal(after.rawReceived - before.rawReceived, name === "read" && payload === "random" ? count : 0);
  samples.sort((a, b) => a - b);
  const percentile = q => samples[Math.ceil(samples.length * q) - 1];
  console.log("RESULT " + JSON.stringify({ phase: name, trial: spec.trial, role, pageBytes, payload,
    waited, grantMeanUs: (after.waitNs - before.waitNs) / waited / 1000,
    resumeP50Us: percentile(0.50), resumeP95Us: percentile(0.95), resumeP99Us: percentile(0.99) }));
}
await barrier("prepared");
const pager = addon.attach(memory, peer.paging._handle.fd, primary, false, true, true);
await barrier("ready");
if (!primary) {
  await measure("read", page => Atomics.load(words, page * stride));
  peer.control.write(digest() + "\n");
  await measure("upgrade", page => Atomics.exchange(words, page * stride, ~page));
}
if (primary) assert.equal((await lines.next()).value, original);
await barrier("verify");
if (primary) for (const page of order) assert.equal(Atomics.load(words, page * stride), ~page);
await barrier("done");
await pager.close();
const receipts = await peer.close();
assert.deepEqual(receipts.map(r => r.channel), ["control", "paging"]);
assert.ok(receipts.every(r => r.exitCode === 0 && r.sent > 0 && r.received > 0));
console.log("RESULT " + JSON.stringify({ phase: "closed", trial: spec.trial, role, receipts }));
process.exit(0);
