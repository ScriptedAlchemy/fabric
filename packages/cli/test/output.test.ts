import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { Writable } from "node:stream";
import test from "node:test";
import { readerClosed, writeOutput } from "../src/output.ts";

function blocked() {
  const writes: (() => void)[] = [];
  const stream = new Writable({ highWaterMark: 1, write(_chunk, _encoding, callback) { writes.push(callback); } });
  return { stream, writes };
}

function noListeners(stream: Writable) {
  for (const event of ["drain", "error", "close"]) assert.equal(stream.listenerCount(event), 0, event);
}

test("a disconnected local output reader can report ENOTCONN during a write", () => {
  // The child can destroy its own stdout and stderr without closing the test runner's pipes.
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { quietBrokenPipes, readerClosed, writeOutput } from "${new URL("../src/output.ts", import.meta.url).href}";
    quietBrokenPipes();
    for (const stream of [process.stdout, process.stderr]) {
      const signal = new AbortController().signal;
      stream.cork();
      const writing = writeOutput(stream, Buffer.alloc(stream.writableHighWaterMark), signal);
      stream.destroy(Object.assign(new Error("write ENOTCONN"), { code: "ENOTCONN", syscall: "write" }));
      await writing;
      if (!readerClosed(stream)) process.exitCode = 1;
      await writeOutput(stream, Buffer.of(1), signal);
    }
  `], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
});

test("a disconnected session stream still reports ENOTCONN to its caller", async t => {
  const { stream } = blocked();
  const writing = writeOutput(stream, Buffer.of(1), t.signal);
  const error = Object.assign(new Error("write ENOTCONN"), { code: "ENOTCONN", syscall: "write" });
  stream.destroy(error);
  await assert.rejects(writing, cause => cause === error);
  assert.equal(readerClosed(stream), false);
  noListeners(stream);
});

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
