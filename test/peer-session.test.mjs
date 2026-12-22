import "./private-home.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connect } from "node:tls";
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

test("both ends of a peer session send small frames without waiting for an ACK", async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-peer-nodelay-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const [exporter, requester] = await Promise.all([
    providerIdentity(join(directory, "exporter")), providerIdentity(join(directory, "requester")),
  ]);
  const immediate = new Set();
  const { setNoDelay } = Socket.prototype;
  t.mock.method(Socket.prototype, "setNoDelay", function (enable = true) {
    if (enable) immediate.add(this.localPort);
    else immediate.delete(this.localPort);
    return setNoDelay.call(this, enable);
  });
  const inbound = new PeerSessions({ key: exporter, localLinks: [], admit: async () => true,
    handle: async (_session, _frame, body) => ({ body }) });
  const outbound = new PeerSessions({ key: requester, localLinks: [], admit: async () => false,
    async handle() { throw new Error("Unexpected peer request"); } });
  // The server leaves the option off, so only the session can set it.
  const server = createServer({ ...exporter, noDelay: false, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" });
  let dialer;
  server.on("upgrade", (request, socket, head) => {
    dialer = socket.remotePort;
    void inbound.accept(request, socket, head);
  });
  server.listen(0, "127.0.0.1");
  t.after(async () => {
    outbound.close();
    inbound.close();
    await server[Symbol.asyncDispose]();
  });
  await once(server, "listening", { signal: t.signal });
  const { port } = server.address();
  const session = await outbound.connect({ id: exporter.id, url: `https://127.0.0.1:${port}` }, t.signal);
  const body = Buffer.from("one line\n");
  assert.deepEqual(await session.frames.exchange({ operation: peerOperation.filesystem,
    stream: session.frames.newStream(), body }, t.signal), body);
  assert.ok(immediate.has(dialer), "the dialing end");
  assert.ok(immediate.has(port), "the accepting end");
});

test("simultaneous provider opens share one session and close it after the final stream", async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-crossed-session-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keys = await Promise.all([providerIdentity(join(directory, "first")), providerIdentity(join(directory, "second"))]);
  const managers = [];
  const servers = keys.map((key, index) => {
    const server = createServer({ ...key, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" });
    server.on("upgrade", (request, socket, head) => { void managers[index].accept(request, socket, head); });
    server.listen(0, "127.0.0.1");
    return server;
  });
  t.after(async () => {
    for (const manager of managers) manager.close();
    await Promise.all(servers.map(server => server[Symbol.asyncDispose]()));
  });
  await Promise.all(servers.map(server => once(server, "listening", { signal: t.signal })));
  const peers = servers.map((server, index) => ({ id: keys[index].id,
    url: `https://127.0.0.1:${server.address().port}` }));

  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (let trial = 0; trial < 24; trial++) {
    const handled = [0, 0];
    for (const [index, key] of keys.entries()) {
      managers[index] = new PeerSessions({ key, localLinks: [], provider: key.id, admit: async () => true,
        async handle(_session, _command, body) { handled[index]++; return { body }; } });
    }
    const connected = await Promise.all(managers.map(async (manager, index) => {
      const session = await manager.connect(peers[1 - index], t.signal);
      const release = session.frames.retain();
      const request = Buffer.from([trial, index]);
      const operation = peerOperation.filesystem;
      const stream = session.frames.newStream();
      assert.equal(stream, keys[index].id < peers[1 - index].id ? 1 : 0x80000001);
      assert.deepEqual(await session.frames.exchange({ operation, stream, body: request }, t.signal), request);
      return { session, release };
    }));
    assert.deepEqual(handled, [1, 1]);
    for (const manager of managers) assert.equal(manager.stats().length, 1);
    t.mock.timers.tick(30_000);
    assert.ok(connected.every(({ session }) => !session.frames.signal.aborted));
    for (const { release } of connected) release();
    t.mock.timers.tick(30_000);
    for (const manager of managers) {
      assert.deepEqual(manager.stats(), []);
      manager.close();
    }
  }
});

// What the peer engine registers for its two lanes.
const laneBytes = 32 * (1024 * 1024 + 4096) + 32 * (64 * 1024 + 4096);
const roce = { prefix: 1, mbps: null, roce: "rxe0" };

/**
 * Stands in for the native engine. A started lane stays in setup until the test closes it, so it keeps its
 * memory reservation; the reservation must be released when the lane closes.
 */
function fakeEngine() {
  const lanes = [];
  return {
    lanes,
    laneBytes,
    start(_local, _remote, port, _key, admitted) {
      assert.equal(port, 0);
      assert.equal(admitted, laneBytes);
      const closed = Promise.withResolvers();
      const lane = { port: 4791, ready: new Promise(() => {}), closed: closed.promise, stop: () => closed.resolve({}),
        stats: () => ({ descriptors: 0, busySlots: 0 }), onCommand() {} };
      lanes.push(lane);
      return lane;
    },
  };
}

async function roceFixture(t, { inboundMiB, outboundMiB, floorMiB }) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-peer-lane-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const [exporter, requester] = await Promise.all([
    providerIdentity(join(directory, "exporter")), providerIdentity(join(directory, "requester")),
  ]);
  const sample = availableMiB => () => ({ at: performance.now(), availableMiB });
  const engine = fakeEngine();
  const inbound = new PeerSessions({ key: exporter, localLinks: [{ address: "10.80.0.1", ...roce, prefix: 30 }],
    admit: async peer => peer === requester.id, async handle() { return {}; },
    native: { engine, memory: { floorMiB, sample: sample(inboundMiB) } } });
  const outbound = new PeerSessions({ key: requester, localLinks: [{ address: "0.0.0.0", ...roce }],
    admit: async () => false, async handle() { return {}; }, probe: async () => undefined,
    native: { engine: { laneBytes, start() { throw new Error("The requester admitted a lane it cannot hold"); } },
      memory: { floorMiB, sample: sample(outboundMiB) } } });
  const lanes = [];
  const server = createServer({ ...exporter, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" });
  server.on("upgrade", (request, socket, head) => {
    // Loopback cannot carry a RoCEv2 route, so this server presents a lane request as one over a cable.
    if (request.headers["fabric-lane"] !== undefined) {
      lanes.push(request.headers["fabric-lane"]);
      request.headers["fabric-lane"] = JSON.stringify({ sender: "10.80.0.2", receiver: "10.80.0.1" });
      Object.defineProperties(socket, { localAddress: { value: "10.80.0.1" }, remoteAddress: { value: "10.80.0.2" } });
    }
    void inbound.accept(request, socket, head);
  });
  server.listen(0, "127.0.0.1");
  t.after(async () => {
    outbound.close();
    inbound.close();
    await server[Symbol.asyncDispose]();
  });
  await once(server, "listening", { signal: t.signal });
  const url = `https://127.0.0.1:${server.address().port}`;
  return { engine, inbound, outbound, lanes, requester, peer: { id: exporter.id, url, links: [{ url, ...roce }] } };
}

test("a requester without memory for a RoCEv2 lane opens on TLS and says why", async t => {
  const { outbound, lanes, peer } = await roceFixture(t, { inboundMiB: 64_000, outboundMiB: 6200, floorMiB: 6196 });
  const session = await outbound.connect(peer, t.signal);
  assert.equal(lanes.length, 0, "the requester asked for no lane it could not hold");
  assert.equal(session.native, undefined);
  assert.equal(session.fallback, "0.0.0.0 to 127.0.0.1: this host refused the RoCEv2 lane: the lane needs 35 MiB beyond a " +
    "6196 MiB floor and 0 MiB held for lanes being set up; 6200 MiB of host memory is available");
  assert.deepEqual(outbound.stats().map(({ transport, fallback }) => ({ transport, fallback })),
    [{ transport: "tls", fallback: session.fallback }]);
});

test("an exporter that refuses a RoCEv2 lane for memory sends its reason and the requester falls back to TLS", async t => {
  const { engine, outbound, lanes, peer } = await roceFixture(t, { inboundMiB: 1030, outboundMiB: 64_000, floorMiB: 1024 });
  const session = await outbound.connect(peer, t.signal);
  assert.equal(lanes.length, 1);
  assert.equal(engine.lanes.length, 0);
  assert.equal(session.native, undefined);
  assert.equal(session.fallback, "0.0.0.0 to 127.0.0.1: The peer refused the RoCEv2 lane: the lane needs 35 MiB beyond a " +
    "1024 MiB floor and 0 MiB held for lanes being set up; 1030 MiB of host memory is available");
});

test("an exporter holds memory for each lane in setup until that lane closes", async t => {
  const { engine, peer, requester } = await roceFixture(t, { inboundMiB: 1024 + 50, outboundMiB: 64_000, floorMiB: 1024 });
  const url = new URL(peer.url);
  async function propose() {
    const socket = connect({ ...requester, host: url.hostname, port: Number(url.port), rejectUnauthorized: false, minVersion: "TLSv1.3" });
    await once(socket, "secureConnect", { signal: t.signal });
    socket.write(`GET /v1/peer HTTP/1.1\r\nHost: ${url.host}\r\nConnection: Upgrade\r\nUpgrade: fabric-peer\r\n` +
      `Fabric-Incarnation: ${randomBytes(16).toString("hex")}\r\nFabric-Attempt: ${randomBytes(16).toString("hex")}\r\n` +
      `Fabric-Lane: ${JSON.stringify({ sender: "10.80.0.2", receiver: "10.80.0.1" })}\r\n\r\n`);
    // Leaving a for-await loop would destroy the socket and close the lane.
    const reply = Promise.withResolvers();
    let head = "";
    socket.on("data", chunk => {
      head += chunk;
      if (head.includes("\r\n\r\n")) reply.resolve(head);
    });
    return { socket, head: await reply.promise };
  }
  const first = await propose();
  assert.match(first.head, /^HTTP\/1\.1 101 /);
  assert.equal(engine.lanes.length, 1);
  // 50 MiB above the floor holds one 34.25 MiB lane, so a second lane in setup at the same time is refused.
  const second = await propose();
  assert.match(second.head, /^HTTP\/1\.1 503 /);
  assert.match(second.head, /\r\nFabric-Lane-Refusal: the lane needs 35 MiB beyond a 1024 MiB floor and 35 MiB held for lanes being set up; 1074 MiB of host memory is available\r\n/);
  second.socket.destroy();
  first.socket.destroy();
  await engine.lanes[0].closed;
  const third = await propose();
  assert.match(third.head, /^HTTP\/1\.1 101 /);
  assert.equal(engine.lanes.length, 2);
  third.socket.destroy();
  await engine.lanes[1].closed;
});

test("a retiring provider keeps its calls and sends its peers' new work to its replacement", async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-peer-retire-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const [exporter, requester] = await Promise.all([
    providerIdentity(join(directory, "exporter")), providerIdentity(join(directory, "requester")),
  ]);
  const gate = Promise.withResolvers();
  const build = name => new PeerSessions({ key: exporter, localLinks: [], admit: async () => true, async handle(_session, frame) {
    if (frame.handle === 2) await gate.promise;
    return { body: Buffer.from(name) };
  } });
  const old = build("old"), next = build("new");
  let current = old;
  const outbound = new PeerSessions({ key: requester, localLinks: [], admit: async () => false, handle: async () => ({}) });
  const server = createServer({ ...exporter, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" });
  server.on("upgrade", (request, socket, head) => { void current.accept(request, socket, head); });
  server.listen(0, "127.0.0.1");
  t.after(async () => {
    for (const sessions of [outbound, old, next]) sessions.close();
    await server[Symbol.asyncDispose]();
  });
  await once(server, "listening", { signal: t.signal });
  const peer = { id: exporter.id, url: `https://127.0.0.1:${server.address().port}` };
  const ask = async (session, handle) => (await session.frames.exchange({ operation: peerOperation.filesystem,
    stream: session.frames.newStream(), handle }, t.signal)).toString();
  const first = await outbound.connect(peer, t.signal);
  const running = ask(first, 2);
  assert.equal(await ask(first, 1), "old");
  current = next;
  old.retire();
  // The notice travels ahead of this reply on the same ordered session.
  await ask(first, 1);
  const second = await outbound.connect(peer, t.signal);
  assert.notEqual(second, first);
  assert.equal(await ask(second, 1), "new");
  assert.equal(await outbound.connect(peer, t.signal), second);
  gate.resolve();
  assert.equal(await running, "old");
});

test("a peer never reaches a provider through a session its replaced build opened later", async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-peer-redial-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const [one, two] = await Promise.all([providerIdentity(join(directory, "one")), providerIdentity(join(directory, "two"))]);
  const build = (key, name) => new PeerSessions({ key, provider: key.id, localLinks: [], admit: async () => true,
    handle: async () => ({ body: Buffer.from(name) }) });
  const old = build(one, "old"), next = build(one, "new"), peer = build(two, "peer");
  const address = {};
  for (const [key, sessions] of [[one, next], [two, peer]]) {
    const server = createServer({ ...key, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" });
    server.on("upgrade", (request, socket, head) => { void sessions.accept(request, socket, head); });
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: t.signal });
    address[key.id] = { id: key.id, url: `https://127.0.0.1:${server.address().port}` };
    t.after(async () => { for (const each of [old, next, peer]) each.close(); await server[Symbol.asyncDispose](); });
  }
  const ask = async session => (await session.frames.exchange({ operation: peerOperation.filesystem,
    stream: session.frames.newStream() }, t.signal)).toString();
  old.retire();
  assert.equal(await ask(await old.connect(address[two.id], t.signal)), "peer", "the replaced build still reaches others for its jobs");
  assert.equal(await ask(await peer.connect(address[one.id], t.signal)), "new");
});
