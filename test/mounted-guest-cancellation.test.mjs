import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { runMountedGuest } from "../packages/cli/src/mounted-guest.ts";

function job() {
  const id = randomUUID();
  return {
    id, command: "true", args: [], cpus: 1, memoryMiB: 256,
    mounts: [{ at: "/work", mode: "ro", grant: {
      export: "fixtures", mode: "ro", job: id, exporter: `SHA256:${"a".repeat(64)}`,
      url: "https://127.0.0.1:1", token: "mount-cancellation-test", expiresAt: Date.now() + 60_000,
    } }],
  };
}

test("cancelling during a pending mount stops the guest and waits for worker teardown", { timeout: 2000 }, async () => {
  const mounting = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const controller = new AbortController();
  const reason = new Error("cancel mounted job");
  let stops = 0, execs = 0, settled = false;
  const vm = {
    async mount() { mounting.resolve(); return new Promise(() => {}); },
    async exec() { execs++; throw new Error("must not execute after a cancelled mount"); },
    async stop() { stops++; await stopped.promise; },
  };
  const running = runMountedGuest({ boot: async () => vm }, new Uint8Array(), async () => ({ async close() {} }), job(), {
    signal: controller.signal, onEvent() {},
  });
  const rejected = assert.rejects(running, error => error === reason).then(() => { settled = true; });
  await mounting.promise;
  controller.abort(reason);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stops, 1);
  assert.equal(settled, false, "admission must retain the guest reservation until stop finishes");
  stopped.resolve();
  await rejected;
  assert.equal(execs, 0);
  assert.equal(stops, 1);
});

test("a guest returned after cancellation is stopped before mounting or running anything", async () => {
  const booted = Promise.withResolvers();
  const controller = new AbortController();
  const reason = new Error("cancel during boot");
  let stops = 0;
  const running = runMountedGuest({ boot: () => booted.promise }, new Uint8Array(), async () => ({ async close() {} }), job(), {
    signal: controller.signal, onEvent() {},
  });
  const rejected = assert.rejects(running, error => error === reason);
  controller.abort(reason);
  booted.resolve({
    async mount() { assert.fail("cancelled boot must not mount"); },
    async exec() { assert.fail("cancelled boot must not exec"); },
    async stop() { stops++; },
  });
  await rejected;
  assert.equal(stops, 1);
});

test("mounted guest results retain streamed output truncation", async () => {
  const bytes = new Uint8Array(1_048_577).fill(65);
  let delivered = 0;
  const vm = {
    async exec() { return { stdout: "0\nMemTotal: 1024 kB\n", stderr: "", exitCode: 0, signal: null }; },
    async spawn() { return {
      stdin: new WritableStream(),
      stdout: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }),
      stderr: new ReadableStream({ start(controller) { controller.close(); } }),
      ended: Promise.resolve({ type: "exit", code: 0 }), async close() {},
    }; },
    async stop() {},
  };
  const result = await runMountedGuest({ boot: async () => vm }, new Uint8Array(), async () => assert.fail("no mounts"),
    { ...job(), mounts: [] }, { signal: new AbortController().signal,
      onEvent(event) { if (event.type === "output") delivered += event.data.byteLength; } });
  assert.equal(delivered, bytes.byteLength);
  assert.equal(result.stdout.length, 1_048_576);
  assert.deepEqual(result.truncated, { stdout: true, stderr: false });
});

test("a mounted job streams before exit with one-shot stdin and no streaming opt-in", async () => {
  const ended = Promise.withResolvers(), output = Promise.withResolvers(), controllers = {};
  const input = Buffer.of(0, 255, 10), written = [], delivered = [];
  let eof = false, stopped = false;
  const vm = {
    async exec() { return { stdout: "0\nMemTotal: 1024 kB\n", stderr: "", exitCode: 0, signal: null }; },
    async spawn() { return {
      stdin: new WritableStream({ write(bytes) { written.push(bytes); }, close() { eof = true; } }),
      stdout: new ReadableStream({ start(controller) { controllers.stdout = controller; controller.enqueue(input); } }),
      stderr: new ReadableStream({ start(controller) { controllers.stderr = controller; } }),
      ended: ended.promise, async close() {},
    }; },
    async stop() { stopped = true; },
  };
  const running = runMountedGuest({ boot: async () => vm }, new Uint8Array(), async () => assert.fail("no mounts"),
    { ...job(), mounts: [], input: { base64: input.toString("base64") } }, { signal: new AbortController().signal,
      onEvent(event) { if (event.type === "output") { delivered.push(event.data); output.resolve(); } } });
  await Promise.race([output.promise, running.then(() => assert.fail("job completed before output was delivered"))]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  assert.equal(eof, true);
  assert.deepEqual(Buffer.concat(written), input);
  assert.deepEqual(Buffer.concat(delivered), input);
  controllers.stdout.close();
  controllers.stderr.close();
  ended.resolve({ type: "exit", code: 0 });
  assert.equal((await running).exitCode, 0);
  assert.equal(stopped, true);
});
