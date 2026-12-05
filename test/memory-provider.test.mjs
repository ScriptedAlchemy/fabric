import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { serveQuiescentMemory } from "../lab/federation/memory.mjs";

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
