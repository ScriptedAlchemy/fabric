import "./private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPeerApplicationHost, servePeerApplicationHost } from "@fabric/application/peer";
import { peerOperation } from "@fabric/contract/peer";
import { PeerSessions } from "@fabric/peer";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { createHost } from "../packages/application/test/fixtures/host.ts";

test("enrolled application observers preserve ownership, cancellation and provider incarnation", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "fabric-peer-application-"));
  const [exporter, caller, denied] = await Promise.all(
    ["exporter", "caller", "denied"].map(name => providerIdentity(join(scratch, name))),
  );
  const members = new Set([caller.id, denied.id]);
  const local = createHost({ id: "counter-host" });
  const started = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  let dropReply;
  const host = { ...local, async invoke(name, verb, value, options) {
    if (verb === "wait") {
      started.resolve();
      options.signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
    }
    return local.invoke(name, verb, value, options);
  } };
  const serve = host => {
    const handle = servePeerApplicationHost({ host, allow: new Set([caller.id]), liveMembers: () => members });
    return new PeerSessions({ key: exporter, localLinks: [], admit: async id => members.has(id),
      async handle(session, frame, body, signal) {
        if (frame.operation === peerOperation.reset) return {};
        const result = await handle(session, frame, body, signal);
        const request = JSON.parse(body.toString());
        if ((request.verb ?? request.operation) === dropReply) {
          dropReply = undefined;
          session.frames.close();
        }
        return result;
      },
    });
  };
  let inbound = serve(host);
  const outbound = key => new PeerSessions({ key, localLinks: [], admit: async () => false, async handle() { return { error: 1 }; } });
  const sessions = outbound(caller);
  const unapproved = outbound(denied);
  const server = createServer({ ...exporter, minVersion: "TLSv1.3", requestCert: true, rejectUnauthorized: false });
  server.on("upgrade", (request, socket, head) => { void inbound.accept(request, socket, head); });
  server.listen(0, "127.0.0.1");
  t.after(async () => {
    sessions.close();
    unapproved.close();
    inbound.close();
    await server[Symbol.asyncDispose]();
    await rm(scratch, { recursive: true, force: true });
  });
  await once(server, "listening", { signal: t.signal });
  const target = { id: exporter.id, url: `https://127.0.0.1:${server.address().port}` };
  const options = { sessions, target, id: host.id };
  await assert.rejects(createPeerApplicationHost({ ...options, sessions: unapproved }), /not approved/);
  const observer = await createPeerApplicationHost(options);
  const service = await observer.create({ name: "counter", capability: "counter" });
  assert.deepEqual(await observer.inspect("counter"), service);
  await assert.rejects(observer.invoke("counter", "add", "invalid"), /number/);
  const peer = await sessions.connect(target, t.signal);
  const unchecked = await peer.command(peerOperation.application, peer.frames.newStream(),
    Buffer.from(JSON.stringify({ schema: 1, id: "bad", operation: "invoke", name: "counter", verb: "add", input: "invalid" })), t.signal);
  assert.equal(JSON.parse(unchecked.toString()).error.code, "invalid-input");

  const owner = { host: "dependent-host", name: "dependent" };
  await observer.retain("counter", owner);
  await assert.rejects(observer.close("counter"), /depend/);
  const stop = new AbortController();
  const reason = new Error("cancel this application call");
  const failure = assert.rejects(observer.invoke("counter", "wait", {}, { signal: stop.signal }), error => error === reason);
  await started.promise;
  stop.abort(reason);
  await failure;
  await cancelled.promise;

  dropReply = "add";
  await assert.rejects(observer.invoke("counter", "add", 2), /dispatched/);
  assert.equal(await observer.invoke("counter", "get", {}), 3);
  dropReply = "release";
  await assert.rejects(observer.release("counter", owner), /dispatched/);
  await observer.release("counter", owner);
  await observer.dispose();
  const next = await createPeerApplicationHost(options);
  assert.equal(await next.invoke("counter", "get", {}), 3);

  const old = await sessions.connect(target, t.signal);
  const disconnected = once(old.frames.signal, "abort");
  inbound.close();
  await disconnected;
  await local.dispose();
  const replacement = createHost({ id: local.id });
  await replacement.create({ name: "counter", capability: "counter" });
  inbound = serve(replacement);
  t.after(() => replacement.dispose());
  await assert.rejects(next.invoke("counter", "add", 4), /restarted/);
  const fresh = await createPeerApplicationHost(options);
  assert.equal(await fresh.invoke("counter", "get", {}), 0);
});
