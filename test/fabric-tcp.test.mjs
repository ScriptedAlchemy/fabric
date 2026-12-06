import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { openPeer } from "../federation/fabric/transport.mjs";

const proof = (psk, label, session, channel, nonce) =>
  createHmac("sha256", psk).update(`UKFABRIC-TCP ${label} ${session} ${channel} `).update(nonce).digest();

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), "uk-tcp-test-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function serverFor(t, accepted) {
  const sockets = [];
  const server = createServer(socket => {
    sockets.push(socket);
    socket.on("error", () => {});
    accepted(socket, sockets.length);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  return { sockets, endpoint: { host: "127.0.0.1", port: server.address().port } };
}

test("aborting primary TCP authentication closes both pending streams promptly", { timeout: 3000 }, async t => {
  const connected = Promise.withResolvers();
  const remote = await serverFor(t, (_socket, count) => { if (count === 2) connected.resolve(); });
  const controller = new AbortController();
  const opening = openPeer("primary", { kind: "auto", directory: await directory(t), rdma: false, encryption: "off",
    exchange: async () => JSON.stringify({ version: 1, rdma: { available: false }, privateLink: true, tcp: remote.endpoint }),
  }, { signal: controller.signal });
  t.after(() => controller.abort());
  await connected.promise;
  const closed = Promise.all(remote.sockets.map(socket => { socket.resume(); return once(socket, "close"); }));
  const reason = new Error("cancel stalled TCP authentication");
  const rejected = assert.rejects(opening, error => error === reason);
  controller.abort(reason);
  await Promise.race([rejected, delay(1000).then(() => assert.fail("TCP setup ignored cancellation"))]);
  await closed;
});

test("a failed TCP stream closes its authenticated sibling", { timeout: 3000 }, async t => {
  let session, psk;
  const closed = [];
  const remote = await serverFor(t, socket => {
    closed.push(once(socket, "close"));
    const nonce = Buffer.alloc(32, 7);
    socket.write(nonce);
    socket.once("data", claim => {
      const channel = claim[0] === 0 ? "control" : "paging";
      socket.write(channel === "control" ? proof(psk, "server", session, channel, nonce) : Buffer.alloc(32));
    });
  });
  const opening = openPeer("primary", { kind: "auto", directory: await directory(t), rdma: false, encryption: "off",
    exchange: async (_channel, value) => {
      const offer = JSON.parse(value);
      session = offer.session; psk = Buffer.from(offer.psk, "base64");
      return JSON.stringify({ version: 1, rdma: { available: false }, privateLink: true, tcp: remote.endpoint });
    },
  });
  await assert.rejects(opening, /paging did not prove the session key/);
  await Promise.race([Promise.all(closed), delay(1000).then(() => assert.fail("the sibling TCP socket leaked"))]);
});

test("aborting secondary TCP setup closes a lone authenticated control stream", { timeout: 3000 }, async t => {
  const session = "partial-tcp", psk = Buffer.alloc(32, 21);
  const offered = Promise.withResolvers(), controller = new AbortController();
  const opening = openPeer("secondary", { kind: "auto", directory: await directory(t), rdma: false, encryption: "off",
    exchange: async (_channel, value) => {
      offered.resolve(JSON.parse(value).tcp);
      return JSON.stringify({ version: 1, session, psk: psk.toString("base64"), rdma: { available: false }, privateLink: true });
    },
  }, { signal: controller.signal });
  t.after(() => controller.abort());
  const endpoint = await offered.promise;
  const socket = connect(endpoint.port, endpoint.host);
  t.after(() => socket.destroy());
  const [nonce] = await once(socket, "data");
  socket.write(Buffer.concat([Buffer.of(0), proof(psk, "client", session, "control", nonce)]));
  const [answer] = await once(socket, "data");
  assert.deepEqual(answer, proof(psk, "server", session, "control", nonce));
  const closed = once(socket, "close");
  const reason = new Error("cancel incomplete TCP pair");
  controller.abort(reason);
  await assert.rejects(opening, error => error === reason);
  await Promise.race([closed, delay(1000).then(() => assert.fail("the partial TCP pair leaked"))]);
});
