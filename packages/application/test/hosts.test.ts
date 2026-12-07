import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import test from "node:test";
import { createHttpApplicationHost, serveApplicationHost } from "../src/http.ts";
import { createWorkerApplicationHost } from "../src/worker.ts";
import { createHost } from "./fixtures/host.ts";
import type { ApplicationHost } from "../src/types.ts";

const token = "test-application-token-0123456789abcdef";
const bootstrap = new URL("./fixtures/host.ts", import.meta.url);

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 2000) {
  const deadline = performance.now() + timeoutMs;
  while (!await predicate()) {
    if (performance.now() > deadline) throw new Error("Condition was not observed before the test deadline");
    await setTimeout(5);
  }
}

test("HTTP observers can disconnect and attach to the same persistent service", async t => {
  const local = createHost({ id: "http-host" });
  const server = await serveApplicationHost({ host: local, token });
  t.after(async () => { await server.close(); await local.dispose(); });
  const first = await createHttpApplicationHost({ url: server.url, token, id: local.id });
  await first.create({ name: "counter", capability: "counter" });
  assert.equal(await first.invoke("counter", "add", 3), 3);
  await first.dispose();
  await assert.rejects(first.inspect("counter"), /closed/);
  const second = await createHttpApplicationHost({ url: server.url, token });
  t.after(() => second.dispose());
  assert.equal((await second.inspect("counter")).release, "a".repeat(64));
  assert.equal(await second.invoke("counter", "add", 4), 7);
  await assert.rejects(second.invoke("counter", "add", "invalid"), /number/);
  await second.close("counter");
  await assert.rejects(second.invoke("counter", "get", {}), /not running/);
});

test("HTTP hosts enforce authentication, origin restrictions, payload limits and explicit TLS", async t => {
  const local = createHost({ id: "secure-host" });
  const server = await serveApplicationHost({ host: local, token, maxMessageBytes: 2048 });
  t.after(async () => { await server.close(); await local.dispose(); });
  await assert.rejects(createHttpApplicationHost({ url: server.url, token: "other-application-token-0123456789abcdef" }), /401/);
  await assert.rejects(createHttpApplicationHost({ url: "http://192.0.2.1/application/v1", token }), /HTTPS/);
  await assert.rejects(serveApplicationHost({ host: local, token, hostname: "0.0.0.0" }), /TLS/);
  const origin = await fetch(server.url, { method: "POST", headers: { authorization: `Bearer ${token}`, origin: "https://example.com", "content-type": "application/json" }, body: '{"schema":1,"id":"id","operation":"describe"}' });
  assert.equal(origin.status, 403);
  const large = await fetch(server.url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: " ".repeat(3000) });
  assert.equal(large.status, 413);
  const client = await createHttpApplicationHost({ url: server.url, token });
  t.after(() => client.dispose());
  assert.deepEqual(client.resources, ["store"]);
  await assert.rejects(client.create({ name: "bad", capability: "counter", resources: { state: "absent" } }), /not registered/);
});

test("HTTP host sessions prevent stale observers from executing after a server restart", async t => {
  const firstHost = createHost({ id: "same-id" });
  const firstServer = await serveApplicationHost({ host: firstHost, token });
  t.after(async () => { await firstServer.close(); await firstHost.dispose(); });
  const client = await createHttpApplicationHost({ url: firstServer.url, token });
  t.after(() => client.dispose());
  await client.create({ name: "counter", capability: "counter" });
  assert.equal(await client.invoke("counter", "add", 9), 9);
  await firstServer.close();
  await firstHost.dispose();
  const secondHost = createHost({ id: "same-id" });
  await secondHost.create({ name: "counter", capability: "counter" });
  const secondServer = await serveApplicationHost({ host: secondHost, token, port: Number(new URL(firstServer.url).port) });
  t.after(async () => { await secondServer.close(); await secondHost.dispose(); });
  await assert.rejects(client.invoke("counter", "add", 1), /session changed/);
  assert.equal(await secondHost.invoke("counter", "get", {}), 0);
  const attached = await createHttpApplicationHost({ url: secondServer.url, token });
  t.after(() => attached.dispose());
  assert.equal(await attached.invoke("counter", "add", 2), 2);
});

test("HTTP cancellation ends the call without destroying or replaying its service", async t => {
  const local = createHost({ id: "cancel-host" });
  const server = await serveApplicationHost({ host: local, token });
  const client = await createHttpApplicationHost({ url: server.url, token });
  t.after(async () => { await client.dispose(); await server.close(); await local.dispose(); });
  await client.create({ name: "counter", capability: "counter" });
  const controller = new AbortController();
  const pending = client.invoke("counter", "wait", {}, { signal: controller.signal });
  const failed = assert.rejects(pending, /cancel/);
  await waitFor(async () => await client.invoke("counter", "get", {}) === 1);
  controller.abort(new Error("cancel this call"));
  await failed;
  assert.equal(await client.invoke("counter", "get", {}), 1);
});

test("HTTP cancellation reaches descriptor lookup before an uncached invocation", async t => {
  const local = createHost({ id: "lookup-host" });
  await local.create({ name: "counter", capability: "counter" });
  let inspected!: () => void;
  const seen = new Promise<void>(resolve => { inspected = resolve; });
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  let invoked = 0;
  const host: ApplicationHost = { ...local,
    async inspect(name) { inspected(); await gate; return local.inspect(name); },
    async invoke(...args) { invoked++; return local.invoke(...args); },
  };
  const server = await serveApplicationHost({ host, token });
  const client = await createHttpApplicationHost({ url: server.url, token });
  t.after(async () => { resume(); await client.dispose(); await server.close(); await local.dispose(); });
  const controller = new AbortController();
  const pending = client.invoke("counter", "get", {}, { signal: controller.signal });
  const failed = assert.rejects(pending, /stop lookup/);
  await seen;
  controller.abort(new Error("stop lookup"));
  await Promise.race([failed, setTimeout(500).then(() => { throw new Error("Lookup cancellation did not settle promptly"); })]);
  assert.equal(invoked, 0);
});

test("worker hosts preserve state, same-host dependency bindings, and cancellation", async t => {
  const host = await createWorkerApplicationHost({ module: bootstrap, data: { id: "worker-host" }, id: "worker-host" });
  t.after(() => host.terminate());
  await host.create({ name: "counter", capability: "counter" });
  await host.create({ name: "dependent", capability: "dependent", dependencies: { counter: { host: host.id, name: "counter" } } });
  assert.equal(await host.invoke("dependent", "add", 4), 4);
  await assert.rejects(host.close("counter"), /depend/);
  const controller = new AbortController();
  const pending = host.invoke("counter", "wait", {}, { signal: controller.signal });
  const failed = assert.rejects(pending, /cancel worker/);
  await waitFor(async () => await host.invoke("counter", "get", {}) === 5);
  controller.abort(new Error("cancel worker"));
  await failed;
  assert.equal(await host.invoke("counter", "get", {}), 5);
  await host.close("dependent");
  await host.close("counter");
  await host.dispose();
});

test("worker loss fails pending calls without starting a replacement worker", async t => {
  const host = await createWorkerApplicationHost({ module: bootstrap });
  t.after(() => host.terminate());
  await host.create({ name: "counter", capability: "counter" });
  await assert.rejects(host.invoke("counter", "exit", {}), /worker exited/);
  await assert.rejects(host.inspect("counter"), /worker exited/);
  await host.dispose();
});

test("worker disposal preserves a host still retained by an external dependent", async t => {
  const host = await createWorkerApplicationHost({ module: bootstrap });
  t.after(() => host.terminate());
  await host.create({ name: "counter", capability: "counter" });
  const owner = { host: "external", name: "consumer" };
  await host.retain("counter", owner);
  await assert.rejects(host.dispose(), /depend|retained|in use/);
  assert.equal(await host.invoke("counter", "add", 1), 1);
  await host.release("counter", owner);
  await host.dispose();
});

test("HTTP server disposal refusal leaves the host accessible to its dependents", async t => {
  const host = createHost({ id: "retained-http" });
  const server = await serveApplicationHost({ host, token });
  const client = await createHttpApplicationHost({ url: server.url, token });
  const owner = { host: "external", name: "consumer" };
  t.after(async () => { await host.release("counter", owner); await client.dispose(); await server.close(); await host.dispose(); });
  await client.create({ name: "counter", capability: "counter" });
  await client.retain("counter", owner);
  await assert.rejects(server.close({ disposeHost: true }), /depend|retained|in use/);
  assert.equal(await client.invoke("counter", "add", 1), 1);
  await client.release("counter", owner);
  await server.close({ disposeHost: true });
});

test("a cancelled HTTP retain cannot attach its owner after rollback has released it", async t => {
  const local = createHost({ id: "lease-host" });
  await local.create({ name: "counter", capability: "counter" });
  let started!: () => void;
  const seen = new Promise<void>(resolve => { started = resolve; });
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  let finished!: () => void;
  const retained = new Promise<void>(resolve => { finished = resolve; });
  const delayed: ApplicationHost = { ...local, async retain(name, owner, options) {
    started();
    await gate;
    try { await local.retain(name, owner, options); } finally { finished(); }
  } };
  const server = await serveApplicationHost({ host: delayed, token });
  const client = await createHttpApplicationHost({ url: server.url, token });
  const owner = { host: "dependent-host", name: "starting-service" };
  t.after(async () => { resume(); await client.dispose(); await server.close(); await local.release("counter", owner); await local.dispose(); });
  const controller = new AbortController();
  const pending = client.retain("counter", owner, { signal: controller.signal });
  const failed = assert.rejects(pending, /cancel retain/);
  await seen;
  controller.abort(new Error("cancel retain"));
  await failed;
  await client.release("counter", owner);
  resume();
  await retained;
  await local.close("counter");
});
