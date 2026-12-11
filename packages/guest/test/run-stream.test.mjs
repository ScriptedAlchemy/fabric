import assert from "node:assert/strict";
import test from "node:test";
import { execPiped, runCommand } from "../src/run.ts";

function guest(output, close = async () => {}) {
  return {
    async exec() { return { stdout: "0\nMemTotal: 1024 kB\n", stderr: "", exitCode: 0, signal: null }; },
    async spawn() {
      return {
        stdin: new WritableStream(),
        stdout: new ReadableStream({ start(controller) { controller.enqueue(output); controller.close(); } }),
        stderr: new ReadableStream({ start(controller) { controller.close(); } }),
        ended: Promise.resolve({ type: "exit", code: 0 }), close,
      };
    },
    async stop() {},
  };
}

test("cancelling a piped guest releases a stalled observer and waits for child teardown", async () => {
  const controller = new AbortController(), reason = new Error("cancel this command");
  const output = Promise.withResolvers(), observer = Promise.withResolvers();
  const closing = Promise.withResolvers(), closed = Promise.withResolvers();
  let closes = 0, settled = false;
  const vm = guest(new Uint8Array([1]), async () => { closes++; closing.resolve(); await closed.promise; });
  const running = execPiped(vm, "work", [], { signal: controller.signal, onStdin() {},
    onOutput() { output.resolve(); return observer.promise; } });
  const rejected = assert.rejects(running, error => error === reason).then(() => { settled = true; });
  await output.promise;
  controller.abort(reason);
  await closing.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, "cancellation must wait for child resources to be released");
  closed.resolve();
  await rejected;
  assert.equal(closes, 1);
  observer.reject(new Error("observer failed after cancellation"));
  await new Promise(resolve => setImmediate(resolve));
});

test("piped output preserves backpressure until the active observer finishes", async () => {
  const observer = Promise.withResolvers(), output = Promise.withResolvers();
  let closes = 0, settled = false;
  const running = execPiped(guest(new Uint8Array([65]), async () => { closes++; }), "work", [], {
    onStdin() {}, onOutput() { output.resolve(); return observer.promise; },
  }).then(result => { settled = true; return result; });
  await output.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(closes, 0);
  observer.resolve();
  const result = await running;
  assert.equal(result.stdout, "A");
  assert.equal(closes, 1);
});

test("a failed output observer retires the other drain before a piped command rejects", async t => {
  const failed = Promise.withResolvers(), blocked = Promise.withResolvers(), entered = Promise.withResolvers();
  t.after(() => { blocked.resolve(); });
  const reason = new Error("stdout observer failed");
  const delivered = [];
  let closes = 0;
  const child = {
    stdin: new WritableStream(),
    stdout: new ReadableStream({ start(controller) { controller.enqueue(Uint8Array.of(1)); controller.close(); } }),
    stderr: new ReadableStream({ start(controller) {
      controller.enqueue(Uint8Array.of(2)); controller.enqueue(Uint8Array.of(3)); controller.close();
    } }),
    ended: Promise.resolve({ type: "exit", code: 0 }),
    async close() { closes++; },
  };
  const running = execPiped({ async spawn() { return child; } }, "work", [], {
    onStdin() {},
    onOutput(stream, bytes) {
      delivered.push([stream, bytes[0]]);
      if (stream === "stdout") return failed.promise;
      entered.resolve();
      return blocked.promise;
    },
  });
  const rejected = assert.rejects(running, error => error === reason);
  await entered.promise;
  failed.reject(reason);
  await rejected;
  assert.equal(closes, 1);
  assert.equal(child.stdout.locked, false);
  assert.equal(child.stderr.locked, false);
  blocked.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(delivered, [["stdout", 1], ["stderr", 2]]);
});

test("runCommand retains the truncation flags while delivering the full output stream", async () => {
  const bytes = new Uint8Array(1_048_577).fill(65);
  let delivered = 0;
  const result = await runCommand(async () => guest(bytes), "local", "work", [], {
    onStdin() {}, onEvent(event) { if (event.type === "output") delivered += event.data.byteLength; },
  });
  assert.equal(delivered, bytes.byteLength);
  assert.equal(result.stdout.length, 1_048_576);
  assert.deepEqual(result.truncated, { stdout: true, stderr: false });
});
