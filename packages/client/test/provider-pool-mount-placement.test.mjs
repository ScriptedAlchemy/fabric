import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:https";
import { createServer as createTcpServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { EnrolledProviderPool } from "../src/provider-pool.ts";
import { digest, nativeBackend, offer, providerCapabilities } from "../../contract/test/fixtures.ts";

const stopped = { message: /stopped at the first grant/ };
const mounted = (fields = {}) => ({ isolation: "guest", where: { kind: "any" }, command: "/bin/true", args: [], cpus: 1, memoryMiB: 512,
  mounts: [{ export: "fixtures", at: "/work", mode: "ro" }], ...fields });

async function exporter(t, name, exports, grant) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-mount-placement-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = await providerIdentity(join(directory, "identity"));
  const server = createServer({ key: key.key, cert: key.cert, minVersion: "TLSv1.3" }, (request, response) => {
    if (request.url === "/v1/files/grants" && grant) return grant(response);
    const found = request.url === "/v1/files/exports";
    response.writeHead(found ? 200 : 404, { "content-type": "application/json" });
    response.end(JSON.stringify(found ? { exports } : { error: "not found" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = { id: key.id, url: `https://127.0.0.1:${server.address().port}` };
  const view = { state: "ready",
    capabilities: { ...providerCapabilities, id: key.id, name, backends: [...providerCapabilities.backends, nativeBackend], unavailable: [] },
    offer: { ...offer, provider: key.id, roots: { cached: [digest], stagingBytes: 1 << 20 } } };
  return { address, view, key };
}

function registryWith(ready, unreachable) {
  const probe = Promise.withResolvers();
  const waited = Promise.withResolvers();
  const views = [ready.view, { state: "unreachable", id: unreachable, name: "stalled", why: "No answer", lastSeen: 1 }];
  return { waited: waited.promise, release: () => probe.resolve(),
    registry: {
      refresh({ waitForUnreachable = true } = {}) {
        if (!waitForUnreachable) return Promise.resolve();
        waited.resolve();
        return probe.promise;
      },
      list: () => views,
      target: id => id === ready.address.id ? ready.address : undefined,
    } };
}

async function pool(t, registry) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-mount-placement-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = await providerIdentity(directory);
  const dispatched = Promise.withResolvers();
  const stop = new AbortController();
  const client = { async grant(provider, scope) {
    dispatched.resolve([provider, scope]);
    stop.abort(new Error("stopped at the first grant"));
    throw stop.signal.reason;
  } };
  return { pool: new EnrolledProviderPool(registry, client, key), dispatched: dispatched.promise, stop };
}

const unreachable = `SHA256:${"a".repeat(64)}`;

function localPool(ready, self = ready.address) {
  const { registry } = registryWith(ready, unreachable);
  return new EnrolledProviderPool(registry, { grant: async () => "unused" }, ready.key, self);
}

test("a reset during TLS setup leaves a mount job queued at its original deadline", async t => {
  const ready = await exporter(t, "runner", []);
  const reset = createTcpServer(socket => socket.once("data", () => socket.resetAndDestroy()));
  reset.listen(0, "127.0.0.1");
  await once(reset, "listening");
  t.after(() => reset.close());
  const self = { id: ready.key.id, url: `https://127.0.0.1:${reset.address().port}` };
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const deadlineMs = 60_000;
  const turns = [];
  const admission = {
    select(_job, _targets, _fits, place) {
      return { placement: place(new Set()), async release(admitted) {
        turns.push(admitted);
        now = deadlineMs;
      } };
    },
  };
  const fleet = localPool(ready, self);
  const job = mounted();
  job.mounts.push({ export: "metadata", at: "/meta", mode: "ro" });
  const [result] = await fleet.schedule([job], { localExports: new Set(["fixtures", "metadata"]), deadlineMs, admission });
  assert.equal(result.outcome.status, "queued", JSON.stringify(result));
  assert.deepEqual(turns, [false]);
  assert.deepEqual(result.refusals, [{ provider: ready.key.id, name: "runner", state: "pre-dispatch",
    why: `Connection reset while requesting mount grants from ${self.url} (ECONNRESET)` }]);
});

test("cancelling a retry after a truncated grant reply closes the request without submitting a guest", async t => {
  const stop = new AbortController();
  const closed = Promise.withResolvers();
  let requests = 0;
  const ready = await exporter(t, "runner", [], response => {
    if (++requests === 1) return response.write("{", () => response.destroy());
    response.once("close", closed.resolve);
    stop.abort(new Error("cancelled during grant retry"));
  });
  const fleet = localPool(ready);
  const settled = [];
  await assert.rejects(fleet.schedule([mounted()], { localExports: new Set(["fixtures"]), signal: stop.signal,
    onSettled: result => settled.push(result) }), error => error === stop.signal.reason);
  await closed.promise;
  assert.equal(requests, 2);
  assert.deepEqual(settled, []);
});

for (const truncated of [false, true]) {
  test(`a grant refusal stays terminal with ${truncated ? "a reset during its body" : "a reset in its message"}`, async t => {
    let requests = 0;
    const ready = await exporter(t, "runner", [], response => {
      if (++requests > 1) return response.writeHead(403).end('{"error":"unexpected retry"}');
      response.writeHead(403);
      if (truncated) response.write("{", () => response.destroy());
      else response.end('{"error":"read ECONNRESET"}');
    });
    const fleet = localPool(ready);
    const [result] = await fleet.schedule([mounted()], { localExports: new Set(["fixtures"]) });
    assert.equal(requests, 1);
    assert.deepEqual(result.outcome, { status: "refused", reason: { kind: "mount-denied", export: "fixtures",
      why: truncated ? "The exporter answered HTTP 403" : "read ECONNRESET" } });
    assert.deepEqual(result.refusals, []);
  });
}

test("a mounted job is placed on the ready exporter while an unrelated provider's probe is still unanswered", async t => {
  const ready = await exporter(t, "b", [{ name: "fixtures", mode: "ro", allow: { kind: "enrolled" } }]);
  const { registry, waited, release } = registryWith(ready, unreachable);
  t.after(release);
  const { pool: fleet, dispatched, stop } = await pool(t, registry);
  const scheduled = assert.rejects(fleet.schedule([mounted()], { signal: stop.signal, deadlineMs: 120_000 }), stopped);
  const first = await Promise.race([dispatched.then(placed => ({ placed })), waited.then(() => ({ waited: true }))]);
  assert.equal(first.waited, undefined, "mount placement waited for a provider that was already unreachable");
  assert.deepEqual(first.placed, [ready.address.id, "guest-jobs"]);
  await scheduled;
});

test("a pinned mounted job also places without waiting for an unreachable provider", async t => {
  const ready = await exporter(t, "b", [{ name: "fixtures", mode: "ro", allow: { kind: "enrolled" } }]);
  const { registry, waited, release } = registryWith(ready, unreachable);
  t.after(release);
  const { pool: fleet, dispatched, stop } = await pool(t, registry);
  const scheduled = assert.rejects(fleet.schedule([mounted({ where: { kind: "provider", id: ready.address.id } })],
    { signal: stop.signal, deadlineMs: 120_000 }), stopped);
  const first = await Promise.race([dispatched.then(placed => ({ placed })), waited.then(() => ({ waited: true }))]);
  assert.equal(first.waited, undefined, "mount placement waited for a provider that was already unreachable");
  assert.deepEqual(first.placed, [ready.address.id, "guest-jobs"]);
  await scheduled;
});

test("an export that only an unreachable provider may mount is refused at once, with its audience named", async t => {
  const ready = await exporter(t, "b", [{ name: "fixtures", mode: "ro", allow: { kind: "providers", ids: [unreachable] } }]);
  const { registry, waited, release } = registryWith(ready, unreachable);
  t.after(release);
  const { pool: fleet, dispatched } = await pool(t, registry);
  const scheduled = fleet.schedule([mounted()], { deadlineMs: 120_000 });
  const first = await Promise.race([scheduled.then(results => ({ results })), waited.then(() => ({ waited: true })),
    dispatched.then(placed => ({ placed }))]);
  assert.equal(first.waited, undefined, "mount placement waited for a provider that was already unreachable");
  assert.equal(first.placed, undefined, "the job reached a provider that may not mount the export");
  const [refused] = first.results;
  assert.equal(refused.outcome.status, "refused");
  assert.equal(refused.outcome.reason.kind, "mount-denied");
  assert.equal(refused.outcome.reason.export, "fixtures");
  assert.match(refused.outcome.reason.why, /^No ready provider may mount fixtures\. fixtures may be mounted by stalled\.$/);
});

test("an export published by two providers is still refused without a refresh that waits for unreachable members", async t => {
  const first = await exporter(t, "b", [{ name: "fixtures", mode: "ro", allow: { kind: "enrolled" } }]);
  const second = await exporter(t, "c", [{ name: "fixtures", mode: "ro", allow: { kind: "enrolled" } }]);
  const probe = Promise.withResolvers();
  const waited = Promise.withResolvers();
  t.after(() => probe.resolve());
  const views = [first.view, second.view];
  const registry = {
    refresh({ waitForUnreachable = true } = {}) {
      if (!waitForUnreachable) return Promise.resolve();
      waited.resolve();
      return probe.promise;
    },
    list: () => views,
    target: id => [first, second].find(entry => entry.address.id === id)?.address,
  };
  const { pool: fleet, dispatched } = await pool(t, registry);
  const scheduled = fleet.schedule([mounted()], { deadlineMs: 120_000 });
  const settled = await Promise.race([scheduled.then(results => ({ results })), waited.promise.then(() => ({ waited: true })),
    dispatched.then(placed => ({ placed }))]);
  assert.equal(settled.waited, undefined, "mount placement waited for a provider that was already unreachable");
  assert.equal(settled.placed, undefined, "a duplicated export reached a provider");
  const [refused] = settled.results;
  assert.equal(refused.outcome.status, "refused");
  assert.equal(refused.outcome.reason.kind, "mount-denied");
  assert.equal(refused.outcome.reason.why, "Export fixtures is published by more than one provider");
});

const published = [{ name: "fixtures", mode: "ro", allow: { kind: "enrolled" } }];

/** A ready provider whose export list `answer` serves, or never does. */
async function answering(t, name, answer) {
  const entry = await exporter(t, name, []);
  const server = createServer({ key: entry.key.key, cert: entry.key.cert, minVersion: "TLSv1.3" }, (_request, response) => answer(response));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { ...entry, address: { ...entry.address, url: `https://127.0.0.1:${server.address().port}` } };
}
const slowly = (exports, milliseconds) => async response => {
  await delay(milliseconds);
  response.end(JSON.stringify({ exports }));
};
const everyReady = entries => ({ refresh: async () => {}, list: () => entries.map(entry => entry.view),
  target: id => entries.find(entry => entry.address.id === id)?.address });

for (const [speed, answer] of [["at once", slowly(published, 0)], ["slowly", slowly(published, 1500)]]) {
  test(`a provider that never lists its exports does not block a mount whose publisher answers ${speed}`, async t => {
    const publisher = await answering(t, "publisher", answer);
    const { pool: fleet, dispatched, stop } = await pool(t, everyReady([publisher, await answering(t, "silent", () => {})]));
    const scheduled = assert.rejects(fleet.schedule([mounted({ where: { kind: "provider", id: publisher.address.id } })],
      { signal: stop.signal, deadlineMs: 120_000 }), stopped);
    assert.deepEqual(await dispatched, [publisher.address.id, "guest-jobs"]);
    await scheduled;
  });
}

test("a second publisher that answers within a second still makes the export ambiguous", async t => {
  const entries = [await answering(t, "publisher", slowly(published, 0)), await answering(t, "slow", slowly(published, 400)), await answering(t, "silent", () => {})];
  const [refused] = await (await pool(t, everyReady(entries))).pool.schedule([mounted()], { deadlineMs: 120_000 });
  assert.equal(refused.outcome.reason.why, "Export fixtures is published by more than one provider");
});

test("an export nobody published names the providers that did not answer", async t => {
  const entries = [await exporter(t, "empty", []), await answering(t, "silent", () => {}), await answering(t, "broken", response => response.end("{}"))];
  const [refused] = await (await pool(t, everyReady(entries))).pool.schedule([mounted()], { deadlineMs: 120_000 });
  assert.equal(refused.outcome.reason.kind, "mount-denied");
  assert.match(refused.outcome.reason.why, /^unknown export fixtures\. These providers did not say what they publish: /);
  assert.match(refused.outcome.reason.why, /silent at https:\/\/\S+ \(The operation was aborted due to timeout\)/);
  assert.match(refused.outcome.reason.why, /broken at https:\/\/\S+ \(The exporter returned an unreadable export list\)/);
  assert.doesNotMatch(refused.outcome.reason.why, /empty/);
});

test("a publisher that stops answering before the grant leaves the job queued", async t => {
  let lists = 0;
  const publisher = await answering(t, "publisher", response => ++lists === 1 ? response.end(JSON.stringify({ exports: published })) : response.socket.destroy());
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const fleet = new EnrolledProviderPool(everyReady([publisher]), { grant: async () => "unused" }, publisher.key);
  const admission = { select: (_job, _targets, _fits, place) => ({ placement: place(new Set()), async release() { now = 60_000; } }) };
  const [result] = await fleet.schedule([mounted()], { deadlineMs: 60_000, admission });
  assert.equal(result.outcome.status, "queued", JSON.stringify(result));
  assert.match(result.refusals[0].why, /^Connection reset while requesting a grant for fixtures \(ECONNRESET\): unknown export fixtures\. /);
  assert.ok(result.refusals[0].why.includes(`publisher at ${publisher.address.url}`), result.refusals[0].why);
});
