import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { membershipClient } from "../src/discovery-enrollment.ts";

const limit = 16;

/** A seed that answers a request only when the test says so, as a long round trip would hold it. */
async function heldSeed(t) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-seed-connections-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { key, cert, id } = await providerIdentity(join(directory, "identity"));
  const held = [], sockets = new Set(), arrivals = new EventTarget();
  let received = 0;
  const server = createServer({ key, cert, minVersion: "TLSv1.3" }, (request, response) => {
    received++;
    sockets.add(request.socket);
    const body = request.url.endsWith("/check") ? { id } : { fabricName: "test", self: { id, url, name: "seed" }, providers: [] };
    held.push({ socket: request.socket, answer: () => { response.end(JSON.stringify(body)); } });
    request.resume();
    arrivals.dispatchEvent(new Event("request"));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `https://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); server.close(); });
  const client = membershipClient({ seed: { id, url }, fabricName: "test", access: { id, credential: "c".repeat(43) } },
    async seed => seed, { key, cert }, [{ address: "127.0.0.1", prefix: 8, mbps: null }]);
  return {
    id, client, held, sockets, received: () => received,
    async waiting(count) { while (held.length < count) await once(arrivals, "request", { signal: t.signal }); },
  };
}

test("a provider far from its seed has several grant checks in flight, and a burst never opens more connections", async t => {
  const seed = await heldSeed(t);
  const checks = Array.from({ length: 3 * limit }, () => seed.client.check("t".repeat(43), "guest-jobs"));
  for (let answered = 0; answered < checks.length; answered += limit) {
    // One connection would hold back all but one of these until it is answered.
    await seed.waiting(limit);
    assert.equal(seed.held.length, limit);
    for (const request of seed.held.splice(0)) request.answer();
  }
  assert.deepEqual(await Promise.all(checks), checks.map(() => seed.id));
  assert.equal(seed.received(), checks.length);
  assert.equal(seed.sockets.size, limit);

  const next = seed.client.check("t".repeat(43), "guest-jobs");
  await seed.waiting(1);
  seed.held.splice(0)[0].answer();
  assert.equal(await next, seed.id);
  assert.equal(seed.sockets.size, limit, "a later check reuses a connection");
});

test("a request that gives up in the queue is never sent, and one in flight ends no other", async t => {
  const seed = await heldSeed(t);
  const inFlight = new AbortController(), queued = new AbortController();
  const aborted = assert.rejects(seed.client.providers(inFlight.signal), /gave up/);
  await seed.waiting(1);
  const others = Array.from({ length: limit - 1 }, () => seed.client.check("t".repeat(43), "guest-jobs"));
  await seed.waiting(limit);
  const left = assert.rejects(seed.client.providers(queued.signal), /left the queue/);
  const last = seed.client.check("t".repeat(43), "guest-jobs");
  queued.abort(new Error("left the queue"));
  await left;

  inFlight.abort(new Error("gave up"));
  await aborted;
  // Its place goes to the request that still waits, on a new connection.
  await seed.waiting(limit + 1);
  for (const request of seed.held.splice(0)) request.answer();
  assert.deepEqual(await Promise.all([...others, last]), Array(limit).fill(seed.id));
  assert.equal(seed.received(), limit + 1);
  assert.equal(seed.sockets.size, limit + 1);
});
