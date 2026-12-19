import "./private-home.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { openPeerMount } from "@fabric/client/peer-mount";
import { peerOperation } from "@fabric/contract/peer";
import { runMountedGuest } from "../packages/cli/src/mounted-guest.ts";
import { providerFixture } from "./provider-fixture.mjs";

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

for (const late of ["resolve", "reject"]) {
  test(`native mount teardown releases provider admission before a late read can ${late}`, async t => {
    const entered = Promise.withResolvers(), nativeRead = Promise.withResolvers();
    const unmounted = Promise.withResolvers(), stopped = Promise.withResolvers();
    let retained = 0, owned = 0;
    let stoppedRead;
    const fixture = await providerFixture(t, { limits: { concurrency: 1 }, startGuest: async (execution, context) => {
      const mounted = job().mounts[0];
      mounted.grant.job = context.id;
      const frames = {
        signal: new AbortController().signal, newStream: () => 7,
        retain() { retained++; return () => { retained--; }; },
        async exchange({ operation }) {
          if (operation === peerOperation.unmount) unmounted.resolve();
          else assert.equal(operation, peerOperation.mount);
          return Buffer.from('{"result":null}');
        },
      };
      const native = { invoke() {
        owned++;
        entered.resolve();
        return nativeRead.promise.finally(() => { owned--; });
      } };
      const attr = { type: "file", mode: 0o644, uid: 0, gid: 0, size: "4096", dev: "0", ino: "1", nlink: "1",
        atimeMs: "0", mtimeMs: "0", ctimeMs: "0" };
      const machine = { async boot() { return {
        async mount(_at, fs) {
          const file = await fs.open("/held", { read: true, write: false, truncate: false, append: false });
          stoppedRead = assert.rejects(file.read(0, 4096), { code: "ECANCELED" });
          await stoppedRead;
        },
        async stop() { stopped.resolve(); },
      }; } };
      const session = { frames, native, async filesystem() {
        return Buffer.from(JSON.stringify({ result: { handle: "1", writable: false, attr } }));
      } };
      return runMountedGuest(machine, new Uint8Array(), (_mount, signal) => openPeerMount(
        { connect: async () => session }, { id: mounted.grant.exporter, url: mounted.grant.url }, mounted.grant,
        mounted.grant, signal), { ...execution, mounts: [mounted] }, context);
    } });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const submission = await fixture.submit();
    assert.equal(submission.status, 200);
    await Promise.race([entered.promise, submission.stream.then(outcome => assert.fail(JSON.stringify(outcome)))]);
    assert.equal(fixture.server.freeSlots(), 0);
    fixture.server.active.get(submission.id).controller.abort(new Error("cancel mounted guest"));
    await Promise.all([unmounted.promise, stopped.promise, stoppedRead]);
    assert.equal(fixture.server.freeSlots(), 0);
    assert.equal(retained, 1);

    t.mock.timers.tick(30_000);
    await nextTurn();
    assert.equal(fixture.server.freeSlots(), 1);
    assert.equal(fixture.server.reservedMemoryMiB(), 0);
    assert.equal(retained, 0);
    assert.equal(owned, 1, "teardown did not release memory still owned by the engine");

    if (late === "resolve") nativeRead.resolve(Buffer.alloc(4096));
    else nativeRead.reject(new Error("read failed after teardown"));
    await nextTurn();
    assert.equal(owned, 0);
    assert.equal(retained, 0);
    await submission.stream;
  });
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
