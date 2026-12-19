import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { parseApplicationHostRequest, parseApplicationHostResponseJson, parseApplicationStreamItem } from "@fabric/contract/application";
import { createHttpApplicationHost, serveApplicationHost } from "../src/http.ts";
import { createWorkerApplicationHost } from "../src/worker.ts";
import { parsed, responseValue } from "../src/transport.ts";
import { createHost } from "./fixtures/stream-host.ts";

const token = "test-application-token-0123456789abcdef";
const fixture = new URL("./fixtures/stream-host.ts", import.meta.url);

test("stream wire parsing validates operation fields and discriminates items from completion", () => {
  const envelope = { schema: 1, id: "test" };
  const cursor = randomUUID();
  assert.equal(parseApplicationHostRequest({ ...envelope, operation: "stream-open", name: "test", verb: "items", input: null }).ok, true);
  for (const operation of ["stream-next", "stream-cancel"]) {
    assert.equal(parseApplicationHostRequest({ ...envelope, operation, cursor }).ok, true);
    assert.equal(parseApplicationHostRequest({ ...envelope, operation, cursor: "bad" }).ok, false);
    assert.equal(parseApplicationHostRequest({ ...envelope, operation, cursor, name: "test" }).ok, false);
  }
  assert.deepEqual(parsed(parseApplicationStreamItem({ done: false, value: null })), { done: false, value: null });
  assert.equal(parseApplicationStreamItem({ done: false }).ok, false);
  assert.equal(parseApplicationStreamItem({ done: true, value: null }).ok, false);
});

for (const kind of ["http", "worker"] as const) {
  test(`${kind} streams advance on demand, validate each item, and preserve the service`, async t => {
    const owner = createHost();
    const server = kind === "http" ? await serveApplicationHost({ host: owner, token, maxMessageBytes: 2048 }) : undefined;
    const observer = server === undefined ? await createWorkerApplicationHost({ module: fixture, maxMessageBytes: 2048 }) :
      await createHttpApplicationHost({ url: server.url, token });
    t.after(async () => { await observer.dispose(); await server?.close(); await owner.dispose(); });
    await observer.create({ name: "counter", capability: "counter" });
    const stream = observer.stream!("counter", "items", "normal")[Symbol.asyncIterator]();
    const stats = async () => Object.entries(await observer.invoke("counter", "stats", {}) ?? {});
    assert.deepEqual(await stats(), [["pulls", 0], ["stops", 0]]);
    assert.deepEqual(await stream.next(), { done: false, value: 10 });
    assert.deepEqual(await stats(), [["pulls", 1], ["stops", 0]]);
    assert.deepEqual(await stream.next(), { done: false, value: 20 });
    assert.deepEqual(await stream.next(), { done: true, value: undefined });
    assert.deepEqual(await stats(), [["pulls", 2], ["stops", 1]]);
    const early = observer.stream!("counter", "items", "normal")[Symbol.asyncIterator]();
    assert.deepEqual(await early.next(), { done: false, value: 10 });
    await early.return!();
    assert.deepEqual(await stats(), [["pulls", 3], ["stops", 2]]);
    await assert.rejects(observer.invoke("counter", "items", "normal"), /requires streaming/);
    await assert.rejects(observer.stream!("counter", "get", {})[Symbol.asyncIterator]().next(), /unary/);
    await assert.rejects(observer.stream!("counter", "items", "invalid")[Symbol.asyncIterator]().next(), /number/);
    await assert.rejects(observer.stream!("counter", "items", "oversized")[Symbol.asyncIterator]().next(), /413|exceeds/);
    assert.equal(await observer.invoke("counter", "get", {}), 0);
  });
}

test("HTTP observers return, abort, and disconnect streams without disposing the owner", async t => {
  let waiting = Promise.withResolvers<void>();
  let stopped = Promise.withResolvers<void>();
  const owner = createHost(null, () => waiting.resolve(), () => stopped.resolve());
  const server = await serveApplicationHost({ host: owner, token });
  const observer = await createHttpApplicationHost({ url: server.url, token });
  t.after(async () => { await observer.dispose(); await server.close(); await owner.dispose(); });
  await observer.create({ name: "counter", capability: "counter" });
  const early = observer.stream!("counter", "items", "normal")[Symbol.asyncIterator]();
  assert.deepEqual(await early.next(), { done: false, value: 10 });
  await early.return!();
  await stopped.promise;

  for (const close of ["return", "abort", "dispose"] as const) {
    waiting = Promise.withResolvers<void>();
    stopped = Promise.withResolvers<void>();
    const abort = new AbortController();
    const stream = observer.stream!("counter", "items", "wait", { signal: abort.signal })[Symbol.asyncIterator]();
    await stream.next();
    const pending = assert.rejects(stream.next(), /closed the stream|stop stream/);
    await waiting.promise;
    await assert.rejects(stream.next(), /pending pull/);
    if (close === "return") await stream.return!();
    else if (close === "abort") abort.abort(new Error("stop stream"));
    else await observer.dispose();
    await pending;
    await stopped.promise;
    assert.equal(await owner.invoke("counter", "get", {}), 0);
  }
});

test("HTTP bounds open streams and scopes cursors to authenticated observers", async t => {
  const owner = createHost();
  const server = await serveApplicationHost({ host: owner, token, maxPending: 1 });
  t.after(async () => { await server.close(); await owner.dispose(); });
  await owner.create({ name: "counter", capability: "counter" });
  const first = randomUUID(), second = randomUUID();
  let session: string | undefined;
  async function send(observer: string, request: Record<string, unknown>) {
    const id = randomUUID();
    const response = await fetch(server.url, { method: "POST", headers: {
      authorization: `Bearer ${token}`, "content-type": "application/json", "x-fabric-application-observer": observer,
      ...(session === undefined ? {} : { "x-fabric-application-session": session }),
    }, body: JSON.stringify({ schema: 1, id, ...request }) });
    session ??= response.headers.get("x-fabric-application-session") ?? undefined;
    return responseValue(parsed(parseApplicationHostResponseJson(await response.text())), id);
  }
  await send(first, { operation: "describe" });
  const open = { operation: "stream-open", name: "counter", verb: "items", input: "normal" };
  const cursor = await send(first, open);
  await assert.rejects(send(second, open), /too many open streams/);
  await assert.rejects(send(second, { operation: "stream-next", cursor }), /unavailable/);
  await send(second, { operation: "stream-cancel", cursor });
  const next = { operation: "stream-next", cursor };
  assert.deepEqual(Object.entries(await send(first, next) ?? {}), [["done", false], ["value", 10]]);
  await send(first, next);
  await send(first, next);
  assert.equal(typeof await send(second, open), "string");
});
