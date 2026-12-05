// Per-page round-trip latency of one paging path between two hosts, with no
// guest: the secondary touches pages the primary owns and times each access.
//   read     a page this host lacks: request, 64 KiB answer, install
//   upgrade  a write to a page both hold: invalidate round trip, no payload
//   recall   (primary) read back pages the secondary now owns exclusively
// Run through lab/scripts/fabric-launch.mjs --program lab/demos/fabric/wire-latency.mjs.
// spec: { trial, pages, payload: "random" | "compressible" | "code" | "file", compression,
//         pollUs, loseAfterMs, touchAfterMs, lossLog, transport: { kind: "rdma", paging: "direct" | "bridge", ... }
//                         or { kind: "auto", rdma: false, encryption: "off", address } }
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { closeSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { loadAddon } from "../../../federation/fabric/native.mjs";
import { openPeer } from "../../federation/fabric/transport.mjs";
import { stdioExchange } from "./exchange.mjs";

const [role, encoded] = process.argv.slice(2);
const spec = JSON.parse(Buffer.from(encoded, "base64"));
const primary = role === "primary";
const base = pathToFileURL(resolve(spec.dist ?? "dist", "node") + "/");
const { exports: addon } = await loadAddon("pager", { base });
const { pageSize: pageBytes } = addon.probe();
const count = spec.pages ?? 2048;
const wasmPages = Math.ceil(count * pageBytes / 65536);
const memory = new WebAssembly.Memory({ initial: wasmPages, maximum: wasmPages, shared: true });
const words = new Int32Array(memory.buffer);
const stride = pageBytes / words.BYTES_PER_ELEMENT;

// The same shuffled page order on both hosts.
const order = Array.from({ length: count }, (_, i) => i);
let seed = 17;
for (let i = count - 1; i > 0; i--) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  const j = seed % (i + 1);
  [order[i], order[j]] = [order[j], order[i]];
}
const payload = spec.payload ?? "random";
assert.ok(["random", "compressible", "code", "file"].includes(payload));
if (primary) {
  if (payload === "code" || payload === "file") {
    const offset = spec.fileOffset ?? 0;
    assert.ok(Number.isSafeInteger(offset) && offset >= 0);
    const fd = openSync(payload === "code" ? process.execPath : spec.payloadFile, "r");
    const bytes = new Uint8Array(memory.buffer);
    try {
      let pos = 0;
      while (pos < bytes.length) {
        const read = readSync(fd, bytes, pos, bytes.length - pos, offset + pos);
        assert.ok(read, "Input file ended before the requested pages");
        pos += read;
      }
    } finally { closeSync(fd); }
  }
  if (payload === "random") {
    for (let i = 0; i < words.length; ++i) { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; words[i] = seed; }
  }
  for (const page of order) words[page * stride] = page + 1;
}
const digest = () => createHash("sha256").update(new Uint8Array(memory.buffer)).digest("hex");
const original = primary ? digest() : undefined;
let updated;
if (primary) {
  for (const page of order) words[page * stride] = ~page;
  updated = digest();
  for (const page of order) words[page * stride] = page + 1;
}

const peer = await openPeer(role, { ...spec.transport, exchange: stdioExchange() }, { base });
let handle = peer.paging.wire;
if (!handle) {
  peer.paging.pause();
  peer.paging._handle.readStop();
  handle = peer.paging._handle.fd;
}
const lines = createInterface({ input: peer.control })[Symbol.asyncIterator]();
async function barrier(name) {
  peer.control.write(name + "\n");
  assert.equal((await lines.next()).value, name);
}

// Accesses run on a worker thread, as a guest's vCPUs do, so this thread's
// event loop stays free for transports that relay through it (TLS).
const toucher = `
const { parentPort, workerData: { buffer, order, stride, phase } } = require("node:worker_threads");
const words = new Int32Array(buffer);
const samples = new Float64Array(order.length);
for (let i = 0; i < order.length; i++) {
  const page = order[i], at = page * stride;
  const start = process.hrtime.bigint();
  const value = phase === "upgrade" ? Atomics.exchange(words, at, ~page) : Atomics.load(words, at);
  samples[i] = Number(process.hrtime.bigint() - start) / 1000;
  if (value !== (phase === "recall" ? ~page : page + 1)) throw new Error("page " + page + " held " + value);
}
parentPort.postMessage(samples);`;

let pager;
async function measure(phase) {
  const before = pager.stats();
  const started = performance.now();
  const worker = new Worker(toucher, { eval: true, workerData: { buffer: memory.buffer, order, stride, phase } });
  const [samples] = await once(worker, "message");
  const elapsedMs = performance.now() - started;
  const after = pager.stats();
  const waited = after.waited - before.waited;
  assert.equal(waited, count, `${phase}: expected one round trip per page`);
  samples.sort();
  const at = q => Math.round(samples[Math.min(count - 1, Math.ceil(count * q) - 1)] * 10) / 10;
  console.log("RESULT " + JSON.stringify({ phase, trial: spec.trial, role, kind: peer.kind, paging: peer.pagingPath ?? "socket",
    transport: after.transport, pollUs: after.pollUs, pageBytes, payload: spec.payload ?? "random", compression: Boolean(spec.compression),
    pages: count, elapsedMs, wireBytesReceived: after.wireBytesReceived - before.wireBytesReceived,
    rawReceived: after.rawReceived - before.rawReceived, compressedReceived: after.compressedReceived - before.compressedReceived,
    pagerMeanUs: Math.round((after.waitNs - before.waitNs) / waited / 100) / 10,
    meanUs: Math.round(samples.reduce((a, b) => a + b, 0) / count * 10) / 10,
    p50Us: at(0.50), p95Us: at(0.95), p99Us: at(0.99), maxUs: at(1) }));
}

await barrier("prepared");
pager = addon.attach(memory, handle, primary, false, true, Boolean(spec.compression), false, 2, false, false, null, "off",
  ...(spec.pollUs !== undefined ? [spec.pollUs] : []));
await barrier("ready");
// Peer-loss check: the primary dies without closing anything. The secondary's
// pager must stop the process (exit 75) instead of leaving a fault waiting,
// whether it is idle (loseAfterMs < touchAfterMs) or mid-request.
if (spec.loseAfterMs !== undefined) {
  if (primary) setTimeout(() => process.kill(process.pid, "SIGKILL"), spec.loseAfterMs);
  else {
    // The launcher drops this host's output once the primary dies, so the
    // pager's last words go to a file: stderr becomes descriptor 2 again.
    closeSync(2);
    openSync(spec.lossLog, "a");
    process.stderr.write(`armed ${Date.now()}\n`);
    await new Promise(done => setTimeout(done, spec.touchAfterMs ?? 0));
  }
}
if (!primary) {
  await measure("read");
  peer.control.write(digest() + "\n");
  await measure("upgrade");
} else {
  assert.equal((await lines.next()).value, original, "the secondary read different bytes");
}
await barrier("written");
if (primary) {
  await measure("recall");
  assert.equal(digest(), updated, "recalled pages differ from the expected writes");
}
await barrier("done");
await pager.close();
const receipts = await peer.close();
console.log("RESULT " + JSON.stringify({ phase: "closed", trial: spec.trial, role, sha256: original, updatedSha256: updated, reason: peer.reason,
  receipts: receipts.map(({ channel, sent, received, exitCode }) => ({ channel, sent, received, exitCode })) }));
process.exit(0);
