import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import test from "node:test";
import { lendRegion, serveQuiescentMemory } from "../federation/memory.mjs";

test("lendRegion preserves caller-provided paging streams through a complete lease", async t => {
  const [control, controlPeer] = duplexPair();
  const [paging, pagingPeer] = duplexPair();
  t.after(() => { for (const stream of [control, controlPeer, paging, pagingPeer]) stream.destroy(); });
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  const handshake = once(pagingPeer, "data");
  const lent = lendRegion(memory, { transport: { kind: "sockets", control, paging } });
  const hello = Buffer.from((await handshake)[0]);
  assert.equal(hello.length, 32);
  assert.equal(hello.readUInt32BE(), 0x554b4602);
  hello.writeBigUInt64BE(0n, 24);
  const quiesced = Buffer.alloc(8);
  quiesced.writeUInt32BE(13);
  const finalFrame = once(pagingPeer, "data");
  pagingPeer.write(Buffer.concat([hello, quiesced]));
  assert.deepEqual((await finalFrame)[0], quiesced);
  const result = await lent;
  assert.equal(result.transport.kind, "sockets");
  assert.equal(result.stats.rawSent, 0);
  assert.deepEqual(result.receipts, []);
  assert.equal(paging.destroyed, true);
});

test("cancelling a connected memory lease closes the stream and releases the unchanged region", async t => {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  const original = Buffer.alloc(65536, 17);
  original.copy(Buffer.from(memory.buffer));
  // A second lease must be able to start after the first one is cancelled.
  for (let attempt = 0; attempt < 2; attempt++) {
    const [stream, peer] = duplexPair();
    t.after(() => { stream.destroy(); peer.destroy(); });
    const controller = new AbortController();
    const reason = new Error("cancel the lease");
    const hello = once(peer, "data");
    const result = serveQuiescentMemory(memory, { stream, signal: controller.signal }).catch(error => error);
    assert.equal((await hello)[0].readUInt32BE(), 0x554b4602);
    // The borrower never replies to the handshake, so cancellation must wake the reader.
    controller.abort(reason);
    assert.equal(stream.destroyed, true);
    assert.equal((await result).name, "AbortError");
    assert.deepEqual(Buffer.from(memory.buffer), original);
  }
});

test("an already-cancelled lease sends no handshake", async t => {
  const [stream, peer] = duplexPair();
  t.after(() => { stream.destroy(); peer.destroy(); });
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  const reason = new Error("already cancelled");
  const result = serveQuiescentMemory(memory, { stream, signal: AbortSignal.abort(reason) }).catch(error => error);
  // Let a mistakenly started handshake reach the peer without waiting for its reply.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(peer.readableLength, 0);
  assert.equal(await result, reason);
});

test("a truncated dirty return leaves the entire lent Wasm region intact", { skip: process.platform === "win32" }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "uk-lease-"));
  const socketPath = join(directory, "p");
  const server = createServer();
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(socketPath);
  await once(server, "listening");
  const peer = once(server, "connection");
  const pageSize = 65536;
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true });
  const original = Buffer.alloc(2 * pageSize, 17);
  original.copy(Buffer.from(memory.buffer));
  const rejected = assert.rejects(serveQuiescentMemory(memory, { socketPath, signal: AbortSignal.timeout(5000) }),
    /disconnected before completing the lease/);
  const [socket] = await peer;
  try {
    function frame(op, page, payload = Buffer.alloc(0)) {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(op);
      header.writeUInt32BE(page, 4);
      return Buffer.concat([header, payload]);
    }
    const chunks = socket[Symbol.asyncIterator]();
    let pending = Buffer.alloc(0);
    async function expectFrame(expected) {
      while (pending.length < expected.length) {
        const { value, done } = await chunks.next();
        assert.ok(!done, "Peer lost the provider");
        pending = Buffer.concat([pending, value]);
      }
      assert.deepEqual(pending.subarray(0, expected.length), expected);
      pending = pending.subarray(expected.length);
    }
    const hello = Buffer.alloc(24);
    hello.writeBigUInt64BE(BigInt(pageSize));
    hello.writeBigUInt64BE(BigInt(original.length), 8);
    hello.writeBigUInt64BE(1n, 16);
    await expectFrame(frame(0x554b4602, 0, hello));
    hello.writeBigUInt64BE(0n, 16);
    socket.write(Buffer.concat([frame(0x554b4602, 0, hello), frame(2, 0), frame(2, 1), frame(13, 0)]));
    for (const id of [0, 1]) await expectFrame(frame(4, id, original.subarray(id * pageSize, (id + 1) * pageSize)));
    await expectFrame(frame(8, 0));
    socket.write(frame(11, 0, Buffer.alloc(pageSize, 29)));
    await expectFrame(frame(8, 1));
    socket.end(frame(11, 1, Buffer.alloc(17, 43)));
    await rejected;
    assert.deepEqual(Buffer.from(memory.buffer), original);
  } finally {
    socket.destroy();
  }
});
