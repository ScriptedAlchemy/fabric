import "./private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { filesystemBytesType, filesystemWriteHeader } from "@fabric/contract";
import { createFilesystemServer } from "@fabric/provider/filesystem-provider";

const token = "test-filesystem-credential";
const origin = "https://workspaces.example";
const readonly = { read: true, write: false, truncate: false, append: false };

async function filesystem(t) {
  const temp = await mkdtemp(join(tmpdir(), "fabric-filesystem-"));
  const root = join(temp, "workspace");
  await mkdir(root);
  const server = await createFilesystemServer({ root, token, allowOrigins: [origin] });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(temp, { force: true, recursive: true });
  });
  const url = `http://127.0.0.1:${server.address().port}/v1/filesystem`;
  async function post(op, args, headers = { authorization: `Bearer ${token}` }) {
    const writing = op === "write";
    const res = await fetch(url, {
      method: "POST", headers: { "content-type": writing ? filesystemBytesType : "application/json", ...headers,
        ...(writing && { [filesystemWriteHeader]: JSON.stringify(args.slice(0, 2)) }) },
      body: writing ? args[2] : JSON.stringify({ op, args }),
    });
    if (res.headers.get("content-type") === filesystemBytesType) {
      return { status: res.status, result: Buffer.from(await res.arrayBuffer()) };
    }
    return { status: res.status, ...await res.json() };
  }
  async function call(op, ...args) {
    const { status, result, error } = await post(op, args);
    assert.equal(status, 200, error?.message);
    return result;
  }
  return { temp, root, url, post, call };
}

test("filesystem HTTP server shares binary files, stable inodes and open handles", async t => {
  const { root, call, post } = await filesystem(t);
  const binary = Buffer.from(Uint8Array.from({ length: 128 * 1024 }, (_, byte) => byte & 0xff));
  await call("mkdir", "/src", 0o755, {});
  const { handle, writable } = await call("create", "/src/code", 0o644);
  assert.equal(writable, true);
  assert.equal(await call("write", handle, 0, binary), binary.length);
  await call("fsync", handle);
  assert.deepEqual(await readFile(join(root, "src", "code")), binary);
  const { ino, version, size } = await call("getattr", "/src/code");
  assert.match(ino, /^\d+$/);
  assert.ok(Number.isInteger(version) && version > 0);
  assert.equal(size, binary.length);
  assert.equal((await call("readdir", "/src"))[0].ino, ino);

  await call("rename", "/src/code", "/code");
  await call("link", "/code", "/alias");
  await call("remove", "/code", false);
  const reader = await call("open", "/alias", readonly);
  assert.equal(reader.writable, false);
  assert.equal((await call("fileGetattr", reader.handle)).ino, ino);
  assert.equal((await post("write", [reader.handle, 0, Buffer.alloc(0)])).error.code, "EBADF");
  await call("remove", "/alias", false);
  assert.deepEqual(await call("read", reader.handle, 0, binary.length), binary);
  await call("fileSetattr", handle, { size: 17 });
  assert.equal((await call("fileGetattr", reader.handle)).size, 17);
  await call("closeFile", handle);
  await call("closeFile", reader.handle);
  assert.equal((await post("read", [handle, 0, 1])).error.code, "EBADF");
  assert.ok((await call("statfs")).bsize > 0);
});

test("filesystem HTTP server checks authorization, origin and workspace paths", async t => {
  const { call, post, temp, url } = await filesystem(t);
  assert.equal((await post("getattr", ["/"], {})).status, 401);
  for (const [requestOrigin, allowed] of [[origin, origin], ["https://other.example", null]]) {
    const res = await fetch(url, { method: "OPTIONS", headers: { origin: requestOrigin } });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("access-control-allow-origin"), allowed);
  }
  assert.equal((await post("constructor", [])).error.code, "EINVAL");
  assert.equal((await post("getattr", ["/../outside"])).error.code, "EINVAL");
  await mkdir(join(temp, "outside"));
  await writeFile(join(temp, "outside", "message"), "outside");
  await call("symlink", "/link", "../outside", {});
  assert.equal((await call("getattr", "/link")).type, "symlink");
  assert.equal(await call("readlink", "/link"), "../outside");
  assert.equal((await post("readdir", ["/link"])).error.code, "ELOOP");
  assert.equal((await post("getattr", ["/link/message"])).error.code, "ELOOP");
  assert.equal((await post("remove", ["/", true])).error.code, "EBUSY");
  assert.equal(await readFile(join(temp, "outside", "message"), "utf8"), "outside");
});
