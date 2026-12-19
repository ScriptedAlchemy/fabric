import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Writable } from "node:stream";
import test from "node:test";
import { writeOutput } from "../src/output.ts";

function blocked() {
  const writes: (() => void)[] = [];
  const stream = new Writable({ highWaterMark: 1, write(_chunk, _encoding, callback) { writes.push(callback); } });
  return { stream, writes };
}

function noListeners(stream: Writable) {
  for (const event of ["drain", "error", "close"]) assert.equal(stream.listenerCount(event), 0, event);
}

test("concurrent output consumers retain credit until their shared stream drains", async () => {
  const { stream, writes } = blocked();
  const signal = new AbortController().signal;
  let completed = 0;
  const first = writeOutput(stream, new Uint8Array(16), signal).then(() => { completed++; });
  const second = writeOutput(stream, new Uint8Array(16), signal).then(() => { completed++; });
  assert.equal(stream.writableLength, 32);
  assert.equal(completed, 0);
  writes.shift()!();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, 0, "the second consumer still owns queued bytes");
  writes.shift()!();
  await Promise.all([first, second]);
  assert.equal(completed, 2);
  assert.equal(stream.writableLength, 0);
  noListeners(stream);
  stream.destroy();
});

test("output waiting on drain cancels with the caller's reason and removes listeners", async () => {
  const { stream, writes } = blocked();
  const controller = new AbortController(), reason = new Error("stop output");
  const writing = writeOutput(stream, new Uint8Array(16), controller.signal);
  controller.abort(reason);
  await assert.rejects(writing, error => error === reason);
  noListeners(stream);
  writes.shift()!();
  stream.destroy();
});

test("closing or failing a destination releases its waiting output consumers", async () => {
  for (const fail of [false, true]) {
    const { stream } = blocked();
    const writing = writeOutput(stream, new Uint8Array(16), new AbortController().signal);
    const expected = new Error("destination failed");
    const closed = once(stream, "close").catch(() => {});
    stream.destroy(fail ? expected : undefined);
    await assert.rejects(writing, error => fail ? error === expected : error instanceof Error && /closed/.test(error.message));
    await closed;
    noListeners(stream);
  }
});
