import assert from "node:assert/strict";
import { once } from "node:events";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { resolve } from "node:path";
import test from "node:test";

test("the residency vote follows exclusive ownership and ignores shared pages", async () => {
  const { attach } = createRequire(import.meta.url)(resolve(process.argv[2] ?? "dist/node/native/linux-" + process.arch + "/pager.node"));
  const server = createServer({ pauseOnConnect: true });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const connection = once(server, "connection");
  const local = connect(server.address().port, "127.0.0.1");
  await once(local, "connect");
  const [remote] = await connection;
  try {
    for (const socket of [local, remote]) {
      socket.pause();
      socket._handle.readStop();
    }
    const memory = () => new WebAssembly.Memory({ initial: 4, maximum: 4, shared: true });
    const localMemory = memory(), remoteMemory = memory();
    const a = new Uint8Array(localMemory.buffer), b = new Uint8Array(remoteMemory.buffer);
    const offset = 65536;
    a.fill(1, offset, offset * 2);
    const primary = attach(localMemory, local._handle.fd, true);
    const secondary = attach(remoteMemory, remote._handle.fd, false);
    try {
      const vote = () => primary.residency().readInt8(1);
      assert.equal(vote(), -1);
      assert.ok(b.subarray(offset, offset * 2).every(byte => byte === 1));
      assert.equal(vote(), 0);
      b.fill(6, offset, offset * 2);
      assert.equal(vote(), 1);
      assert.ok(a.subarray(offset, offset * 2).every(byte => byte === 6));
      assert.equal(vote(), 0);
      a.fill(7, offset, offset * 2);
      assert.equal(vote(), -1);
    } finally {
      await Promise.all([primary.close(), secondary.close()]);
    }
  } finally {
    local.destroy();
    remote.destroy();
    server.close();
  }
});
