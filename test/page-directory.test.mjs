import assert from "node:assert/strict";
import { once } from "node:events";
import { duplexPair } from "node:stream";
import test from "node:test";
import { routePages } from "../federation/fabric/page-directory.mjs";

const hello = 0x554b4603;
function endpoint() {
  const [peer, router] = duplexPair();
  return { router, peer,
    send(op, bytes = Buffer.alloc(0)) {
      const h = Buffer.alloc(8);
      h.writeUInt32BE(op);
      peer.write(h);
      if (bytes.length) peer.write(bytes);
    },
    async take(op, payload = 0) {
      const size = 8 + payload;
      let bytes;
      while (!(bytes = peer.read(size))) await once(peer, "readable");
      assert.equal(bytes.readUInt32BE(), op);
      assert.equal(bytes.readUInt32BE(4), 0);
      return bytes.subarray(8);
    },
  };
}
async function handshake(root, a, b) {
  for (const e of [b, root, a]) {
    const layout = Buffer.alloc(24);
    layout.writeBigUInt64BE(65536n); layout.writeBigUInt64BE(131072n, 8);
    layout.writeBigUInt64BE(BigInt(e === root), 16);
    e.send(hello, layout);
  }
  await Promise.all([root, a, b].map(e => e.take(hello, 24)));
}

test("directory upgrades a resident writer after revoking other readers and returns its dirty bytes on recall", async () => {
  const [root, a, b] = Array.from({ length: 3 }, endpoint);
  const participant = [root, a, b];
  const routing = routePages(root.router, [a.router, b.router]);
  await handshake(root, a, b);
  const block = Buffer.from([0, 0, 0, 2, 13, 17]);
  const dirty = Buffer.from([0, 0, 0, 2, 29, 42]);
  const compressed = 0x80000000;
  a.send(1); await root.take(1);
  root.send(compressed + 3, block);
  assert.deepEqual(await a.take(compressed + 3, block.length), block);
  b.send(1);
  assert.deepEqual(await b.take(compressed + 3, block.length), block);
  a.send(2);
  await b.take(9);
  assert.equal(a.peer.readableLength, 0);
  await root.take(2);
  root.send(5);
  b.send(12);
  await a.take(5);
  b.send(1);
  await a.take(7);
  a.send(compressed + 10, dirty);
  assert.deepEqual(await b.take(compressed + 3, dirty.length), dirty);
  root.send(8);
  await Promise.all([a.take(9), b.take(9)]);
  a.send(12); b.send(12);
  assert.deepEqual(await root.take(compressed + 11, dirty.length), dirty);
  for (const e of participant) e.send(13);
  await Promise.all(participant.map(e => e.take(13)));
  for (const e of participant) e.peer.end();
  await routing;
});
test("an upstream recall takes precedence over a pending resident upgrade", async () => {
  const [root, a, b] = Array.from({ length: 3 }, endpoint);
  const routing = routePages(root.router, [a.router, b.router]);
  await handshake(root, a, b);
  const first = Buffer.alloc(65536, 1), changed = Buffer.alloc(65536, 2);
  a.send(1); await root.take(1); root.send(3, first); await a.take(3, first.length);
  b.send(1); await b.take(3, first.length);
  a.send(2);
  await Promise.all([b.take(9), root.take(2)]);
  // The root already started a write before receiving the upgrade request.
  root.send(9);
  b.send(12);
  await a.take(9); a.send(12);
  await root.take(12);
  root.send(4, changed);
  assert.deepEqual(await a.take(4, changed.length), changed);
  for (const e of [root, a, b]) e.send(13);
  await Promise.all([root, a, b].map(e => e.take(13)));
  for (const e of [root, a, b]) e.peer.end();
  await routing;
});
test("losing a member tears down the other directory connections", async () => {
  const [root, a, b] = Array.from({ length: 3 }, endpoint);
  const routing = routePages(root.router, [a.router, b.router]);
  a.peer.end();
  await assert.rejects(routing, /disconnected/);
  for (const e of [root, a, b]) assert.ok(e.router.destroyed);
});

test("a full member link allows cached reads to continue on a writable link", { timeout: 3000 }, async t => {
  const [root, fast, slow] = Array.from({ length: 3 }, endpoint);
  const routing = routePages(root.router, [fast.router, slow.router], t.signal);
  routing.catch(() => {});
  await handshake(root, fast, slow);
  const block = Buffer.alloc(65536, 42);
  fast.send(1);
  await root.take(1);
  root.send(3, block);
  assert.deepEqual(await fast.take(3, block.length), block);
  const queued = once(slow.peer, "readable");
  slow.send(1);
  await queued;
  assert.ok(slow.router.writableNeedDrain);
  for (let i = 0; i < 4; i++) {
    fast.send(1);
    await fast.take(6);
  }
  assert.deepEqual(await slow.take(3, block.length), block);
  for (const e of [root, fast, slow]) e.send(13);
  await Promise.all([root, fast, slow].map(e => e.take(13)));
  for (const e of [root, fast, slow]) e.peer.end();
  await routing;
});
