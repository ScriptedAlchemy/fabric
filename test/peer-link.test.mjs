import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { rootRdmaHelper } from "@fabric/guest/rdma";

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const nativeBuildAvailable = process.platform === "linux" &&
  existsSync(resolve(dirname(process.execPath), "../include/node/node_api.h")) &&
  spawnSync("pkg-config", ["--exists", "libibverbs", "librdmacm"]).status === 0;

test("the phase zero addon builds apart from the public packages and loads in Node", {
  skip: !nativeBuildAvailable && "needs Node and RDMA development headers",
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-peer-link-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const build = fileURLToPath(new URL("../experiments/peer-link/build.mjs", import.meta.url));
  const artifact = join(directory, "engine.node");
  const frameTest = join(directory, "frames");
  await run(process.execPath, [build, artifact, frameTest]);
  const engine = require(artifact);
  assert.ok(engine.now() > 0n);
  assert.throws(() => engine.start("0.0.0.0", "invalid", 0, Buffer.alloc(32)), { errno: 22 });
  assert.throws(() => engine.start("127.0.0.1", "127.0.0.1", 0, Buffer.alloc(32), true), { errno: 22 });
  assert.throws(() => engine.start("127.0.0.1", "127.0.0.1", 1, Buffer.alloc(32), "open"), { errno: 22 });

  await t.test("the native engine reads the shared vectors and authenticates each lane class", async () => {
    await run(frameTest, [fileURLToPath(new URL("./fixtures/peer-frame-headers.txt", import.meta.url))]);
  });

  const helper = await rootRdmaHelper(new URL("../dist/node/", import.meta.url));
  await t.test("the local RoCEv2 engine matches four reads and closes its scoped handles", {
    skip: !helper && "needs RDMA",
  }, async () => {
    const [{ address }] = helper.interfaces;
    const fixture = join(directory, "source");
    const contents = Buffer.alloc(16 * 1024);
    for (const [i, byte] of [5, 7, 11, 13].entries()) contents.fill(byte, i * 4096, (i + 1) * 4096);
    await writeFile(fixture, contents);
    const key = Buffer.alloc(32, 0x65);
    const server = engine.start(address, address, 0, key, "open");
    void server.ready.catch(() => {});
    let client;
    try {
      const file = await open(fixture, "r");
      try { server.register(1, 11, file.fd, false, engine.now() + 60_000_000_000n, false); }
      finally { await file.close(); }
      client = engine.start(address, address, server.port, key);
      await Promise.all([server.ready, client.ready]);
      const expiring = await open(fixture, "r");
      try { server.register(2, 22, expiring.fd, false, engine.now() + 60_000_000_000n, false); }
      finally { await expiring.close(); }
      assert.equal(server.stats().descriptors, 2);
      assert.equal(server.renew(2, engine.now()), true);
      const invoke = (op, scope, offset, output) =>
        client.invoke(op, scope, 1, BigInt(offset), output.length, 0, output, Buffer.alloc(80));
      const outputs = Array.from({ length: 4 }, () => Buffer.alloc(4096));
      assert.deepEqual(await Promise.all(outputs.map((bytes, index) => invoke(1, 11, index * 4096, bytes))),
        [4096, 4096, 4096, 4096]);
      assert.deepEqual(Buffer.concat(outputs), contents);
      await assert.rejects(invoke(1, 12, 0, outputs[0]), { errno: 9 });
      assert.equal(await invoke(3, 11, 0, Buffer.alloc(0)), 0);
      await assert.rejects(invoke(1, 11, 0, outputs[0]), { errno: 9 });
      assert.equal(server.stats().descriptors, 0);
      client.stop();
      const [requester, exporter] = await Promise.all([client.closed, server.closed]);
      for (const end of [requester, exporter]) {
        assert.equal(end.reservedBytes, 0);
        assert.equal(end.busySlots, 0);
      }
    } finally {
      client?.stop();
      server.stop();
      await Promise.all([client?.closed, server.closed]);
    }
  });
});
