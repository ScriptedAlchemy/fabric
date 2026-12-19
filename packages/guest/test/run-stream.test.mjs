import "../../../test/private-home.mjs";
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

function controlledGuest(stdin = {}) {
  const ended = Promise.withResolvers(), controllers = {};
  let finished = false, closes = 0, stops = 0;
  const finish = (result = { type: "exit", code: 0 }) => {
    if (finished) return;
    finished = true;
    controllers.stdout.close();
    controllers.stderr.close();
    ended.resolve(result);
  };
  const child = {
    stdin: new WritableStream(stdin),
    stdout: new ReadableStream({ start(controller) { controllers.stdout = controller; } }),
    stderr: new ReadableStream({ start(controller) { controllers.stderr = controller; } }),
    ended: ended.promise,
    async close() { closes++; finish({ type: "closed" }); },
  };
  return {
    child, ...controllers, finish,
    get closes() { return closes; }, get stops() { return stops; },
    vm: { ...guest(new Uint8Array()), async spawn() { return child; }, async stop() { stops++; } },
  };
}

test("runCommand streams both outputs without stdin opt-in and sends EOF", async () => {
  const eof = Promise.withResolvers(), observed = Promise.withResolvers(), events = [];
  const run = controlledGuest({ close() { eof.resolve(); }, write() { assert.fail("no stdin was requested"); } });
  run.stdout.enqueue(new TextEncoder().encode("ready\n"));
  run.stderr.enqueue(new TextEncoder().encode("warning\n"));
  let settled = false;
  const running = runCommand(async () => run.vm, "local", "work", [], {
    onEvent(event) {
      if (event.type !== "output") return;
      events.push([event.stream, new TextDecoder().decode(event.data)]);
      if (events.length === 2) observed.resolve();
    },
  });
  const completed = running.then(() => { settled = true; });
  await Promise.race([observed.promise, completed.then(() => assert.fail("command settled before streaming output"))]);
  await eof.promise;
  assert.equal(settled, false);
  assert.equal(run.closes, 0);
  run.finish({ type: "exit", code: 5 });
  const result = await running;
  assert.deepEqual(events, [["stdout", "ready\n"], ["stderr", "warning\n"]]);
  assert.equal(result.exitCode, 5);
  assert.equal(result.stdout, "ready\n");
  assert.equal(result.stderr, "warning\n");
  assert.equal(run.closes, 1);
  assert.equal(run.stops, 1);
  assert.equal(run.child.stdin.locked, false);
});

test("one-shot stdin stays bounded to one 4096-byte write and streams output concurrently", async () => {
  for (const input of [Uint8Array.from({ length: 8193 }, (_, i) => i % 256), "hello 🌱\0world"]) {
    const started = Promise.withResolvers(), acknowledged = Promise.withResolvers(), echoed = [];
    const expected = typeof input === "string" ? new TextEncoder().encode(input) : input;
    const writes = [];
    let eof = 0;
    const run = controlledGuest({
      write(bytes) {
        writes.push(Uint8Array.from(bytes));
        run.stdout.enqueue(Uint8Array.from(bytes));
        if (writes.length === 1) { started.resolve(); return acknowledged.promise; }
      },
      close() { eof++; run.finish(); },
    });
    const running = execPiped(run.vm, "cat", [], { input, onOutput(_stream, bytes) { echoed.push(bytes); } });
    await Promise.race([started.promise, running.then(() => assert.fail("command ended before taking input"))]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(writes.length, 1);
    assert.equal(eof, 0);
    assert.ok(echoed.length > 0, "stdout is drained while stdin waits for credit");
    acknowledged.resolve();
    await running;
    assert.deepEqual(Buffer.concat(writes), Buffer.from(expected));
    assert.deepEqual(Buffer.concat(echoed), Buffer.from(expected));
    assert.ok(writes.every(bytes => bytes.length <= 4096));
    assert.equal(eof, 1);
    assert.equal(run.child.stdin.locked, false);
  }
});

test("a command may exit before a pending one-shot write completes", async () => {
  const entered = Promise.withResolvers(), accepted = Promise.withResolvers();
  let writes = 0;
  const run = controlledGuest({ write() { writes++; entered.resolve(); return accepted.promise; } });
  const running = execPiped(run.vm, "head", [], { input: new Uint8Array(8193), onOutput() {} });
  await Promise.race([entered.promise, running.then(() => assert.fail("no input was written"))]);
  run.finish();
  assert.equal((await running).exitCode, 0);
  assert.equal(run.child.stdin.locked, false);
  accepted.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes, 1, "the remaining input must not be sent after exit");
});

test("cancellation retires a pending one-shot write and observes its late rejection", async () => {
  const entered = Promise.withResolvers(), accepted = Promise.withResolvers();
  const controller = new AbortController(), reason = new Error("stop input");
  const run = controlledGuest({ write() { entered.resolve(); return accepted.promise; } });
  const running = execPiped(run.vm, "cat", [], { signal: controller.signal, input: new Uint8Array(8193), onOutput() {} });
  await Promise.race([entered.promise, running.then(() => assert.fail("no input was written"))]);
  controller.abort(reason);
  await assert.rejects(running, error => error === reason);
  assert.equal(run.closes, 1);
  assert.equal(run.child.stdin.locked, false);
  accepted.reject(new Error("late stdin failure"));
  await new Promise(resolve => setImmediate(resolve));
});

test("streaming stdin stays open until its writer ends it and rejects writes after the run", async () => {
  const started = Promise.withResolvers(), writes = [];
  let writer, eof = 0;
  const run = controlledGuest({ write(bytes) { writes.push(bytes); }, close() { eof++; run.finish(); } });
  const running = execPiped(run.vm, "cat", [], {
    onStdin(value) { writer = value; started.resolve(); }, onOutput() {},
  });
  await started.promise;
  assert.equal(eof, 0);
  await writer.write(Uint8Array.of(0, 255));
  await writer.end();
  assert.equal((await running).exitCode, 0);
  assert.deepEqual(Buffer.concat(writes), Buffer.of(0, 255));
  assert.equal(eof, 1);
  await assert.rejects(writer.write(Uint8Array.of(1)), { name: "JobStdinClosed" });
});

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

test("a failed output read releases a sibling observer and preserves the first failure", async () => {
  const failure = new Error("stdout read failed"), cleanup = new Error("child close failed");
  const observer = Promise.withResolvers(), entered = Promise.withResolvers();
  let stdout, stderr, closes = 0;
  const vm = { async spawn() {
    stdout = new ReadableStream({ async start(controller) { await entered.promise; controller.error(failure); } });
    stderr = new ReadableStream({ start(controller) { controller.enqueue(Uint8Array.of(1)); } });
    return { stdin: new WritableStream(), stdout, stderr, ended: Promise.resolve({ type: "exit", code: 0 }),
      async close() { closes++; throw cleanup; } };
  } };
  const running = execPiped(vm, "work", [], { onOutput() { entered.resolve(); return observer.promise; } });
  await assert.rejects(running, error => error === failure);
  assert.equal(closes, 1);
  assert.equal(stdout.locked, false);
  assert.equal(stderr.locked, false);
  observer.reject(new Error("observer rejected after teardown"));
  await new Promise(resolve => setImmediate(resolve));
});

test("runCommand retains the truncation flags while delivering the full output stream", async () => {
  const bytes = new Uint8Array(1_048_577).fill(65);
  let delivered = 0;
  const result = await runCommand(async () => guest(bytes), "local", "work", [], {
    onEvent(event) { if (event.type === "output") delivered += event.data.byteLength; },
  });
  assert.equal(delivered, bytes.byteLength);
  assert.equal(result.stdout.length, 1_048_576);
  assert.deepEqual(result.truncated, { stdout: true, stderr: false });
});
