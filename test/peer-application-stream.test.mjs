import "./private-home.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPeerApplicationHost, servePeerApplicationHost } from "@fabric/application/peer";
import { parseApplicationHostResponseJson } from "@fabric/contract/application";
import { peerOperation } from "@fabric/contract/peer";
import { PeerSessions } from "@fabric/peer";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { createHost } from "../packages/application/test/fixtures/stream-host.ts";

test("an enrolled stream stays on its original session even across connections with the same member key", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "fabric-peer-stream-"));
  const [provider, member] = await Promise.all(["provider", "member"].map(name => providerIdentity(join(scratch, name))));
  let stopped = Promise.withResolvers();
  const host = createHost({ id: "peer-host" }, undefined, () => stopped.resolve());
  const members = new Set([member.id]);
  const application = servePeerApplicationHost({ host, allow: members, liveMembers: () => members });
  const inbound = new PeerSessions({ key: provider, localLinks: [], admit: async id => members.has(id),
    handle(session, frame, bytes, signal) {
      return frame.operation === peerOperation.reset ? Promise.resolve({}) : application(session, frame, bytes, signal);
    },
  });
  const outbound = () => new PeerSessions({ key: member, localLinks: [], admit: async () => false,
    async handle() { return { error: 1 }; },
  });
  const first = outbound(), second = outbound();
  const server = createServer({ ...provider, minVersion: "TLSv1.3", requestCert: true, rejectUnauthorized: false });
  server.on("upgrade", (request, socket, head) => { void inbound.accept(request, socket, head); });
  server.listen(0, "127.0.0.1");
  t.after(async () => {
    first.close(); second.close(); inbound.close();
    await server[Symbol.asyncDispose]();
    await host.dispose();
    await rm(scratch, { recursive: true, force: true });
  });
  await once(server, "listening", { signal: t.signal });
  const target = { id: provider.id, url: `https://127.0.0.1:${server.address().port}` };
  const [a, b] = await Promise.all([first.connect(target, t.signal), second.connect(target, t.signal)]);
  const observer = await createPeerApplicationHost({ sessions: first, target, id: host.id });
  t.after(() => observer.dispose());
  await observer.create({ name: "counter", capability: "counter" });

  async function send(session, message) {
    const id = randomUUID();
    const reply = await session.command(peerOperation.application, session.frames.newStream(),
      Buffer.from(JSON.stringify({ schema: 1, id, ...message })), t.signal);
    const parsed = parseApplicationHostResponseJson(reply.toString());
    assert.ok(parsed.ok);
    assert.equal(parsed.value.id, id);
    return parsed.value;
  }
  const opened = await send(a, { operation: "stream-open", name: "counter", verb: "items", input: "normal" });
  assert.ok(opened.ok);
  const next = { operation: "stream-next", cursor: opened.result };
  const stolen = await send(b, next);
  assert.equal(stolen.ok, false);
  assert.match(stolen.error.message, /unavailable/);
  assert.ok((await send(b, { operation: "stream-cancel", cursor: opened.result })).ok);
  const allowed = await send(a, next);
  assert.ok(allowed.ok);
  assert.equal(allowed.result.value, 10);
  assert.ok((await send(a, { operation: "stream-cancel", cursor: opened.result })).ok);
  await stopped.promise;

  stopped = Promise.withResolvers();
  const stream = observer.stream("counter", "items", "normal")[Symbol.asyncIterator]();
  assert.deepEqual(await stream.next(), { done: false, value: 10 });
  a.frames.close();
  await stopped.promise;
  await assert.rejects(stream.next());
  assert.equal(await observer.invoke("counter", "get", {}), 0);
  await assert.rejects(observer.stream("counter", "items", "oversized")[Symbol.asyncIterator]().next(), /exceeds 65536 bytes/);
});
