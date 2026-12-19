import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createWorkerApplicationHost } from "../src/worker.ts";

const bootstrap = new URL("./fixtures/host.ts", import.meta.url);
const probe = new URL("./fixtures/worker-probe.ts", import.meta.url);

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 2000) {
  const deadline = performance.now() + timeoutMs;
  while (!await predicate()) {
    if (performance.now() > deadline) throw new Error("Condition was not observed before the test deadline");
    await setTimeout(5);
  }
}

test("worker startup validates the host description and rejects a non-file bootstrap", async () => {
  await assert.rejects(createWorkerApplicationHost({ module: "https://example.com/host.js" }), /trusted local file/);
  const host = await createWorkerApplicationHost({ module: bootstrap, data: { id: "named-worker" }, id: "named-worker" });
  try {
    assert.equal(host.kind, "worker");
    assert.equal(host.id, "named-worker");
    assert.deepEqual(host.resources, ["store"]);
    await host.create({ name: "counter", capability: "counter" });
    assert.equal(await host.invoke("counter", "add", 2), 2);
  } finally {
    await host.terminate();
  }
});

test("worker reconciliation ends only the creation with the requested identity", async t => {
  const host = await createWorkerApplicationHost({ module: bootstrap });
  t.after(() => host.terminate());
  const creation = randomUUID();
  await host.create({ name: "counter", capability: "counter", creation });
  await host.cancelCreate!("counter", randomUUID());
  assert.equal(await host.invoke("counter", "add", 2), 2);
  await host.cancelCreate!("counter", creation);
  await host.cancelCreate!("counter", creation);
  await assert.rejects(host.inspect("counter"), /not running/);
});

test("worker startup timeout, abort, identity mismatch, and bootstrap failure do not return a host", async () => {
  await assert.rejects(
    createWorkerApplicationHost({ module: probe, data: { mode: "hang-startup" }, timeoutMs: 80 }),
    (error: DOMException) => error.name === "TimeoutError" && /startup timed out/.test(error.message),
  );
  const controller = new AbortController();
  const pending = createWorkerApplicationHost({
    module: probe, data: { mode: "hang-startup" }, signal: controller.signal, timeoutMs: 5_000,
  });
  const failed = assert.rejects(pending, /stop startup/);
  setTimeout(20).then(() => controller.abort(new Error("stop startup")));
  await Promise.race([failed, setTimeout(500).then(() => { throw new Error("Startup cancellation did not settle promptly"); })]);
  await assert.rejects(
    createWorkerApplicationHost({ module: bootstrap, data: { id: "actual-worker" }, id: "expected-worker" }),
    /identity does not match/,
  );
  await assert.rejects(
    createWorkerApplicationHost({ module: probe, data: { mode: "throw-startup" } }),
    /bootstrap failed|worker exited/,
  );
  const aborted = new AbortController();
  aborted.abort(new Error("already stopped"));
  await assert.rejects(createWorkerApplicationHost({ module: bootstrap, signal: aborted.signal }), /already stopped/);
});

test("worker cancellation is prompt and a late result cannot satisfy the call", async (t) => {
  const host = await createWorkerApplicationHost({ module: probe, data: { mode: "late-result", id: "late-worker" }, timeoutMs: 5_000 });
  t.after(() => host.terminate());
  await host.create({ name: "counter", capability: "counter" });
  const controller = new AbortController();
  let settled: unknown = "pending";
  const pending = host.invoke("counter", "wait", {}, { signal: controller.signal }).then(
    (value) => { settled = value; },
    (error) => { settled = error; },
  );
  await waitFor(async () => await host.invoke("counter", "get", {}) === 1);
  controller.abort(new Error("stop late"));
  await Promise.race([pending, setTimeout(500).then(() => { throw new Error("Worker cancellation did not settle promptly"); })]);
  assert.equal(settled instanceof Error ? settled.message : settled, "stop late");
  await setTimeout(400);
  assert.equal(settled instanceof Error ? settled.message : settled, "stop late");
  assert.equal(await host.invoke("counter", "get", {}), 1);
});

test("worker admission cap rejects an extra call and frees the slot on cancel", async (t) => {
  const host = await createWorkerApplicationHost({ module: bootstrap, maxPending: 1 });
  t.after(() => host.terminate());
  await host.create({ name: "counter", capability: "counter" });
  const controller = new AbortController();
  const waiting = host.invoke("counter", "wait", {}, { signal: controller.signal });
  await assert.rejects(host.invoke("counter", "add", 1), /too many pending requests/);
  controller.abort(new Error("release the slot"));
  await assert.rejects(waiting, /release the slot/);
  assert.equal(typeof await host.invoke("counter", "add", 3), "number");
});

test("an oversized worker result fails its request and leaves both services available", async t => {
  const host = await createWorkerApplicationHost({ module: probe, data: { mode: "large-result" }, maxMessageBytes: 2_048 });
  t.after(() => host.terminate());
  await host.create({ name: "first", capability: "example.text" });
  await host.create({ name: "second", capability: "example.text" });
  await assert.rejects(host.invoke("first", "text", 3_000), /Application message exceeds 2048 bytes/);
  assert.equal(await host.invoke("first", "text", 2), "xx");
  assert.equal(await host.invoke("second", "text", 3), "xxx");
});

test("worker request timeout fails that call and does not retry it", async (t) => {
  const host = await createWorkerApplicationHost({ module: bootstrap, timeoutMs: 1_000 });
  t.after(() => host.terminate());
  await host.create({ name: "counter", capability: "counter" });
  const timed = host.invoke("counter", "wait", {});
  const timeout = await Promise.race([
    timed.then(() => { throw new Error("Timed out call resolved"); }, (error: unknown) => error),
    setTimeout(4_000).then(() => { throw new Error("Worker timeout did not settle promptly"); }),
  ]);
  assert.ok(timeout instanceof DOMException);
  assert.equal(timeout.name, "TimeoutError");
  assert.match(timeout.message, /not retried/);
  assert.equal(await host.invoke("counter", "get", {}), 1);
});

test("explicit termination fails pending calls with that reason after the worker exits", async (t) => {
  const host = await createWorkerApplicationHost({ module: bootstrap });
  t.after(() => host.terminate());
  await host.create({ name: "counter", capability: "counter" });
  const waiting = host.invoke("counter", "wait", {});
  await waitFor(async () => await host.invoke("counter", "get", {}) === 1);
  const failed = assert.rejects(waiting, /explicitly terminated/);
  await host.terminate();
  await failed;
  await assert.rejects(host.invoke("counter", "get", {}), /explicitly terminated/);
  await assert.rejects(host.inspect("counter"), /explicitly terminated/);
});
