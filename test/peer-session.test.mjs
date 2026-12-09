import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { membershipProviderId } from "@fabric/contract/membership";
import { peerOperation } from "@fabric/contract/peer";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { PeerDispatchError } from "../packages/peer/src/frames.ts";
import { PeerSessions } from "../packages/peer/src/index.ts";

test("a pinned TLS session multiplexes frame exchanges and loses a dispatched call once", async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-peer-session-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const [exporter, requester] = await Promise.all([
    providerIdentity(join(directory, "exporter")), providerIdentity(join(directory, "requester")),
  ]);
  let admissions = 0;
  let requests = 0;
  let active = 0;
  let maximum = 0;
  const limit = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const inbound = new PeerSessions({ key: exporter, localLinks: [], async admit(peer) {
    admissions++;
    return peer === requester.id;
  }, async handle(session, frame, body, signal) {
    assert.equal(session.peer, requester.id);
    if (frame.operation === peerOperation.reset) return {};
    requests++;
    if (frame.handle === 1) {
      active++;
      maximum = Math.max(maximum, active);
      if (active === 8) limit.resolve();
      await gate.promise;
      active--;
    } else if (frame.handle === 2) {
      await once(signal, "abort");
      cancelled.resolve();
    } else if (frame.handle === 3) {
      session.frames.close();
    }
    return { body };
  } });
  const outbound = new PeerSessions({ key: requester, localLinks: [], async admit() { return false; },
    async handle() { throw new Error("Unexpected peer request"); } });
  const server = createServer({ ...exporter, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" });
  server.on("upgrade", (request, socket, head) => { void inbound.accept(request, socket, head); });
  server.listen(0, "127.0.0.1");
  t.after(async () => {
    outbound.close();
    inbound.close();
    await server[Symbol.asyncDispose]();
  });
  await once(server, "listening", { signal: t.signal });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const peer = { id: exporter.id, url: `https://127.0.0.1:${address.port}` };
  const wrong = { ...peer, id: membershipProviderId(`SHA256:${"1".repeat(64)}`) };
  await assert.rejects(outbound.connect(wrong, t.signal), /does not match/);
  const [session, same] = await Promise.all([outbound.connect(peer, t.signal), outbound.connect(peer, t.signal)]);
  assert.equal(session, same);
  assert.equal(admissions, 1);
  const stream = session.frames.newStream();
  const exchanges = Array.from({ length: 16 }, (_, index) => session.frames.exchange({ operation: peerOperation.filesystem,
    stream, handle: 1, body: Buffer.alloc(1024, index) }, t.signal));
  await limit.promise;
  assert.equal(requests, 8);
  gate.resolve();
  for (const [index, bytes] of (await Promise.all(exchanges)).entries()) assert.deepEqual(bytes, Buffer.alloc(1024, index));
  assert.equal(maximum, 8);
  const abort = new AbortController();
  const reset = session.frames.exchange({ operation: peerOperation.filesystem, stream, handle: 2 }, abort.signal);
  // A dispatch on the same session proves the earlier request reached its handler.
  await session.frames.exchange({ operation: peerOperation.filesystem, stream }, t.signal);
  const reason = new Error("cancel this mount");
  abort.abort(reason);
  await assert.rejects(reset, error => error === reason);
  await cancelled.promise;
  await assert.rejects(session.frames.exchange({ operation: peerOperation.filesystem, stream, handle: 3 }, t.signal), PeerDispatchError);
  assert.equal(requests, 19);
  assert.equal(admissions, 1);
});
