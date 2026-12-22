import assert from "node:assert/strict";
import { open, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { decodePeerFilesystemPage, encodePeerPath, peerOperation } from "@fabric/contract/peer";
import { createExportFileTables } from "@fabric/provider/file-locks";
import { createFilesystemOperations } from "@fabric/provider/filesystem-provider";

const [root, addon, address] = process.argv.slice(2);
const engine = addon ? createRequire(addon)(addon) : undefined;
const files = await createFilesystemOperations(root, createExportFileTables(engine));
const flags = { read: true, write: false, truncate: false, append: false };
const opening = { op: "open", args: ["/hello", flags] };
const expected = "Too many open filesystem handles (limit 16 from RLIMIT_NOFILE minus 64 reserved descriptors)";
let server, client;
try {
  if (engine) {
    const key = Buffer.alloc(32, 64);
    server = engine.start(address, address, 0, key, engine.laneBytes);
    void server.ready.catch(() => {});
    client = engine.start(address, address, server.port, key, engine.laneBytes);
    await Promise.all([server.ready, client.ready]);
    const descriptor = await open(root, "r");
    try { server.bindMount(1, descriptor.fd, root, false, engine.now() + 60_000_000_000n, 0n, 0n); }
    finally { await descriptor.close(); }
  }
  async function native(op, args) {
    const output = Buffer.alloc(64 * 1024);
    const body = Buffer.from(encodePeerPath(op, args));
    const length = await client.command(peerOperation.path, 1, 0, body, output);
    return JSON.parse(Buffer.from(decodePeerFilesystemPage(output.subarray(0, length)).body).toString());
  }

  const ordinary = await Promise.all(Array.from({ length: engine ? 15 : 16 }, () => files.execute(opening)));
  const peer = engine ? (await native("open", opening.args)).result : undefined;
  if (engine) {
    assert.ok(peer?.handle);
    assert.deepEqual(await native("open", opening.args), { error: { code: "EMFILE", message: expected } });
  }
  await assert.rejects(files.execute(opening), { code: "EMFILE", message: expected });
  await files.execute({ op: "closeFile", args: [ordinary[0].handle] });
  await assert.rejects(files.execute({ ...opening, args: ["/missing", flags] }), { code: "ENOENT" });
  if (engine) {
    const { result } = await native("open", opening.args);
    assert.ok(result?.handle);
    assert.deepEqual(await native("closeFile", [result.handle]), { result: null });
  }
  assert.ok((await files.execute(opening)).handle);
  assert.equal(await readFile(new URL("file:///proc/self/limits"), "utf8").then(text => /^Max open files\s+80\s/m.test(text)), true);
  console.log(expected);
} finally {
  client?.stop();
  server?.stop();
  await Promise.allSettled([client?.closed, server?.closed, files.close()]);
}
