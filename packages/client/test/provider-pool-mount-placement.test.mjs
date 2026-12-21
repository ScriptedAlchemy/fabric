import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:https";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { EnrolledProviderPool } from "../src/provider-pool.ts";
import { digest, nativeBackend, offer, providerCapabilities } from "../../contract/test/fixtures.ts";

const stopped = { message: /stopped at the first grant/ };
const mounted = (fields = {}) => ({ isolation: "guest", where: { kind: "any" }, command: "/bin/true", args: [], cpus: 1, memoryMiB: 512,
  mounts: [{ export: "fixtures", at: "/work", mode: "ro" }], ...fields });

/** A provider that publishes `exports` over pinned TLS, so the pool lists them as it would from a real exporter. */
async function exporter(t, name, exports) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-mount-placement-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = await providerIdentity(join(directory, "identity"));
  const server = createServer({ key: key.key, cert: key.cert, minVersion: "TLSv1.3" }, (request, response) => {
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
  return { address, view };
}

/**
 * A registry over one ready exporter and one provider that was unreachable at the last probe. Probing the unreachable
 * one has no answer until `release()`, as for a host that takes seconds to fail. A refresh that does not wait for
 * unreachable members returns at once, like the real registry's, and `waited` records every refresh that does wait.
 */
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

/** A pool whose first guest grant stops the schedule, so the placement is recorded and nothing is dispatched. */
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

test("a mounted job is placed on the ready exporter while an unrelated provider's probe is still unanswered", async t => {
  const ready = await exporter(t, "b", [{ name: "fixtures", mode: "ro", allow: { kind: "enrolled" } }]);
  const { registry, waited, release } = registryWith(ready, unreachable);
  t.after(release);
  const { pool: fleet, dispatched, stop } = await pool(t, registry);
  const scheduled = assert.rejects(fleet.schedule([mounted()], { signal: stop.signal, deadlineMs: 120_000 }), stopped);
  // The stalled probe is never answered here, so only a placement that does not wait for it reaches a grant.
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
