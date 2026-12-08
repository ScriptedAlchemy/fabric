import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, open, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openFilesystem } from "@fabric/client/filesystem-client";
import { createFilesystemServer } from "@fabric/provider/filesystem-provider";
import { filesystemBytesType, filesystemChunkBytes, filesystemWriteHeader, legacyFilesystemChunkBytes } from "@fabric/contract";

test("job cancellation stops pending filesystem I/O and still releases opened handles", { timeout: 2000 }, async () => {
  const controller = new AbortController();
  const opening = Promise.withResolvers();
  const closed = [];
  let calls = 0;
  const fs = openFilesystem("https://example.test", {
    token: "test-token", signal: controller.signal,
    async fetch(_url, init) {
      calls++;
      const { op, args } = JSON.parse(init.body);
      if (op === "closeFile") {
        assert.equal(init.signal.aborted, false, "cleanup needs a live signal");
        closed.push(args[0]);
        return Response.json({});
      }
      if (args[0] === "/ready") return Response.json({ result: { handle: "ready", writable: false } });
      opening.resolve();
      return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
    },
  });
  const flags = { read: true, write: false, truncate: false, append: false };
  await fs.open("/ready", flags);
  const pending = assert.rejects(fs.open("/pending", flags), { code: "ECANCELED" });
  await opening.promise;
  controller.abort(new Error("job cancelled"));
  await pending;
  await assert.rejects(fs.getattr("/not-started"), { code: "ECANCELED" });
  await fs.close();
  assert.deepEqual(closed, ["ready"]);
  assert.equal(calls, 3);
});

test("a filesystem handle returned after cancellation is released before rejecting", async () => {
  const response = Promise.withResolvers();
  const controller = new AbortController();
  const closed = [];
  const fs = openFilesystem("https://example.test", {
    token: "test-token", signal: controller.signal,
    async fetch(_url, init) {
      const { op, args } = JSON.parse(init.body);
      if (op === "open") return response.promise;
      assert.equal(op, "closeFile");
      closed.push(args[0]);
      return Response.json({});
    },
  });
  const pending = assert.rejects(fs.open("/late", { read: true, write: false, truncate: false, append: false }), { code: "ECANCELED" });
  controller.abort();
  response.resolve(Response.json({ result: { handle: "late", writable: false } }));
  await pending;
  await fs.close();
  assert.deepEqual(closed, ["late"]);
});

test("filesystem client preserves errno, inode identity, and binary file data", async () => {
  const requests = [];
  const bytes = Uint8Array.from([255, 0, 128, 9]);
  const inode = "18014398509481985";
  const fs = openFilesystem("https://example.test/disk", {
    token: "test-token",
    async fetch(url, init) {
      assert.equal(url.href, "https://example.test/disk/v1/filesystem");
      assert.equal(init.headers.authorization, "Bearer test-token");
      assert.equal(init.redirect, "error");
      assert.equal(init.credentials, "omit");
      const { op, args } = JSON.parse(init.body);
      requests.push([op, ...args]);
      switch (op) {
        case "open": return Response.json({ result: { handle: "readonly", writable: false } });
        case "create": return Response.json({ result: { handle: "writer", writable: true } });
        case "readdir": return Response.json({ result: [{ name: "a", type: "file", ino: inode, dev: "7" }] });
        case "fileGetattr": return Response.json({ result: { type: "file", ino: inode, dev: "7", version: 0 } });
        case "read": return Response.json({ result: "AP+ACQ==" });
        case "write": return Response.json({ result: Buffer.from(args[2], "base64").length });
        case "closeFile": return Response.json({});
        default: return Response.json({ error: { code: "ENOENT", message: "missing" } }, { status: 404 });
      }
    },
  });
  const flags = { read: true, write: false, truncate: false, append: false };
  const reader = await fs.open("/a", flags);
  const writer = await fs.create("/b", 0o600);
  const identity = { ino: BigInt(inode), dev: 7n };
  assert.deepEqual(await fs.readdir("/"), [{ ...identity, name: "a", type: "file" }]);
  assert.deepEqual(await reader.getattr(), { ...identity, type: "file", version: 0 });
  assert.equal(reader.write, undefined);
  assert.deepEqual(await reader.read(2, 200_000), Uint8Array.of(0, 255, 128, 9));
  assert.equal(await writer.write(4, bytes), bytes.length);
  await assert.rejects(fs.getattr("/missing"), { code: "ENOENT", message: "missing" });
  await reader.close();
  await reader.close();
  await fs.close();
  await assert.rejects(writer.read(0, 4), { code: "EBADF" });
  assert.deepEqual(requests, [
    ["open", "/a", flags], ["create", "/b", 0o600], ["readdir", "/"], ["fileGetattr", "readonly"],
    ["read", "readonly", 2, 131_072], ["write", "writer", 4, "/wCACQ=="], ["getattr", "/missing"],
    ["closeFile", "readonly"], ["closeFile", "writer"],
  ]);
});

test("closing a filesystem also releases handles still opening", async () => {
  const created = Promise.withResolvers();
  const closed = [];
  const fs = openFilesystem("https://example.test", {
    token: "test-token",
    async fetch(_url, init) {
      const { op, args } = JSON.parse(init.body);
      if (op === "create") return created.promise;
      assert.equal(op, "closeFile");
      closed.push(args[0]);
      return Response.json({});
    },
  });
  const open = assert.rejects(fs.create("/a", 0o600), { code: "EBADF" });
  const close = fs.close();
  created.resolve(Response.json({ result: { handle: "late", writable: true } }));
  await Promise.all([open, close]);
  assert.deepEqual(closed, ["late"]);
});

test("a byte-capable filesystem transfers bounded raw data and still serves legacy JSON reads and writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "fabric-filesystem-bytes-"));
  const token = "test-filesystem-token";
  try {
    await using server = await createFilesystemServer({ root, token });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    const payload = new Uint8Array(filesystemChunkBytes + 1);
    payload.set([0, 255, 128], 1);
    const transfers = [];
    const fs = openFilesystem(origin, {
      token,
      async fetch(url, init) {
        const response = await fetch(url, init);
        if (init.headers["content-type"] === filesystemBytesType) {
          assert.equal(init.body.byteLength, filesystemChunkBytes);
          assert.equal(JSON.parse(init.headers[filesystemWriteHeader])[1], 0);
          transfers.push("write");
        }
        if (init.headers.accept === filesystemBytesType) {
          assert.equal(response.headers.get("content-type"), filesystemBytesType);
          transfers.push("read");
        }
        return response;
      },
    });
    const file = await fs.create("/bytes", 0o600);
    assert.equal(await file.write(0, payload), filesystemChunkBytes);
    assert.deepEqual(await file.read(0, payload.length), payload.subarray(0, filesystemChunkBytes));
    await using native = await open(join(root, "bytes"), "r+");
    await native.write(Uint8Array.of(7), 0, 1, 2);
    assert.deepEqual(await file.read(1, 3), Uint8Array.of(0, 7, 128));
    assert.deepEqual(await file.read(filesystemChunkBytes, 8), new Uint8Array());
    assert.deepEqual(transfers, ["write", "read", "read", "read"]);
    await fs.close();

    const post = async (op, ...args) => {
      const response = await fetch(`${origin}/v1/filesystem`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ op, args }),
      });
      assert.equal(response.status, 200);
      return (await response.json()).result;
    };
    const { handle } = await post("open", "/bytes", { read: true, write: true, append: false, truncate: false });
    assert.equal(await post("read", handle, 1, 3), "AAeA");
    assert.equal(await post("write", handle, 1, "AQ=="), 1);
    assert.deepEqual((await readFile(join(root, "bytes"))).subarray(0, 4), Buffer.of(0, 1, 7, 128));
    await post("closeFile", handle);
    const response = await fetch(`${origin}/v1/filesystem`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`, "content-type": filesystemBytesType,
        [filesystemWriteHeader]: JSON.stringify([handle, 0]),
      },
      body: payload,
    });
    assert.equal(response.status, 413);
    await response.body.cancel();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("read-ahead versions change on same-size rewrites with preserved mtime", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-filesystem-versions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "payload");
  const mtime = 1_700_000_000;
  await writeFile(path, "first");
  await utimes(path, mtime, mtime);
  const token = "test-filesystem-token";
  await using server = await createFilesystemServer({ root, token });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const fs = openFilesystem(`http://127.0.0.1:${server.address().port}`, { token });
  try {
    const file = await fs.open("/payload", { read: true, write: false, append: false, truncate: false });
    const before = await file.getattr();
    assert.equal(before.version, 0, "clients without read revalidation keep direct reads");
    assert.ok(Number.isInteger(before.readaheadVersion) && before.readaheadVersion > 0);
    assert.equal((await fs.getattr("/payload")).readaheadVersion, before.readaheadVersion);
    await file.read(0, 5);
    assert.equal((await file.getattr()).readaheadVersion, before.readaheadVersion, "reading does not change the data version");
    await writeFile(path, "after");
    await utimes(path, mtime, mtime);
    const after = await file.getattr();
    assert.equal(after.ino, before.ino);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.notEqual(after.readaheadVersion, before.readaheadVersion);
    assert.equal((await fs.getattr("/payload")).readaheadVersion, after.readaheadVersion);
  } finally {
    await fs.close();
  }
});

test("a peer with only the original byte capability still receives 128 KiB operations", async () => {
  const fs = openFilesystem("https://example.test", {
    token: "test-token",
    async fetch(_url, init) {
      if (init.body instanceof Uint8Array) {
        assert.equal(init.body.length, legacyFilesystemChunkBytes);
        return Response.json({ result: init.body.length });
      }
      const { op, args } = JSON.parse(init.body);
      if (op === "open") return Response.json({ result: { handle: "file", writable: true, binary: true } });
      if (op === "closeFile") return Response.json({ result: null });
      assert.equal(op, "read");
      assert.equal(args[2], legacyFilesystemChunkBytes);
      return new Response(new Uint8Array(args[2]), {
        headers: { "content-type": filesystemBytesType, "content-length": String(args[2]) },
      });
    },
  });
  const file = await fs.open("/file", { read: true, write: true, truncate: false, append: false });
  assert.equal(await file.write(0, new Uint8Array(filesystemChunkBytes)), legacyFilesystemChunkBytes);
  assert.equal((await file.read(0, filesystemChunkBytes)).length, legacyFilesystemChunkBytes);
  await fs.close();
});

test("a truncated byte response is an error instead of a successful short read", async () => {
  const fs = openFilesystem("https://example.test", {
    token: "test-token",
    async fetch(_url, init) {
      const { op } = JSON.parse(init.body);
      if (op === "open") return Response.json({ result: { handle: "file", writable: false, binary: true } });
      if (op === "closeFile") return Response.json({ result: null });
      assert.equal(op, "read");
      return new Response(Uint8Array.of(1, 2), { headers: { "content-type": filesystemBytesType, "content-length": "4" } });
    },
  });
  const file = await fs.open("/file", { read: true, write: false, truncate: false, append: false });
  await assert.rejects(file.read(0, 4), { code: "EPROTO" });
  await fs.close();
});

test("filesystem mutations map empty wire results to the Unkernel void API", async () => {
  const fs = openFilesystem("https://example.test", {
    token: "test-token",
    async fetch(_url, init) {
      const { op } = JSON.parse(init.body);
      return Response.json({ result: op === "open" ? { handle: "file", writable: false } : null });
    },
  });
  assert.equal(await fs.mkdir("/work", 0o700), undefined);
  const file = await fs.open("/work/a", { read: true, write: false, truncate: false, append: false });
  assert.equal(await file.fsync(), undefined);
  await fs.close();
});
