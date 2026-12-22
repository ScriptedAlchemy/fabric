import "./private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { filesystemFromOperations, openFilesystem } from "@fabric/client/filesystem-client";
import { createFilesystemServer } from "@fabric/provider/filesystem-provider";
import { filesystemBytesType, filesystemChunkBytes, filesystemWriteHeader } from "@fabric/contract";

// An open answers the attributes of the file it opened beside its handle.
const openedAttr = { type: "file", size: 0, version: 1 };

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
      if (args[0] === "/ready") return Response.json({ result: { handle: "ready", writable: false, attr: openedAttr } });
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
  response.resolve(Response.json({ result: { handle: "late", writable: false, attr: openedAttr } }));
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
      if (init.body instanceof Uint8Array) {
        const [handle, offset] = JSON.parse(init.headers[filesystemWriteHeader]);
        requests.push(["write", handle, offset, [...init.body]]);
        return Response.json({ result: init.body.length });
      }
      const { op, args } = JSON.parse(init.body);
      requests.push([op, ...args]);
      switch (op) {
        case "open": return Response.json({ result: { handle: "readonly", writable: false, attr: openedAttr } });
        case "create": return Response.json({ result: { handle: "writer", writable: true } });
        case "readdir": return Response.json({ result: [{ name: "a", type: "file", ino: inode, dev: "7" }] });
        case "fileGetattr": return Response.json({ result: { type: "file", ino: inode, dev: "7", version: 31 } });
        case "read": return new Response(Uint8Array.of(0, 255, 128, 9), {
          headers: { "content-type": filesystemBytesType, "content-length": "4" },
        });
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
  assert.deepEqual(await reader.getattr(), { ...identity, type: "file", version: 31 });
  assert.equal(reader.write, undefined);
  assert.deepEqual(await reader.read(2, 200_000), Uint8Array.of(0, 255, 128, 9));
  assert.equal(await writer.write(4, bytes), bytes.length);
  await assert.rejects(fs.getattr("/missing"), { code: "ENOENT", message: "missing" });
  await reader.close();
  await reader.close();
  await fs.close();
  await assert.rejects(writer.read(0, 4), { code: "EBADF" });
  assert.deepEqual(requests, [
    ["open", "/a", flags], ["create", "/b", 0o600, { append: false }], ["readdir", "/"], ["fileGetattr", "readonly"],
    ["read", "readonly", 2, 200_000], ["write", "writer", 4, [...bytes]], ["getattr", "/missing"],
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

test("a filesystem transfers at most 1 MiB of raw data per operation and refuses JSON file writes", async () => {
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
      return response;
    };
    const opened = await post("open", "/bytes", { read: true, write: true, append: false, truncate: false });
    assert.equal(opened.status, 200);
    const { result: { handle, ...attributes } } = await opened.json();
    const stat = await lstat(join(root, "bytes"), { bigint: true });
    assert.deepEqual({ ...attributes, attr: { ...attributes.attr, atimeMs: 0, version: 0 } }, { writable: true, attr: {
      type: "file", mode: Number(stat.mode & 0o7777n), size: Number(stat.size), nlink: 1, atimeMs: 0, mtimeMs: Number(stat.mtimeNs) / 1e6,
      ctimeMs: Number(stat.ctimeNs) / 1e6, ino: String(stat.ino), dev: String(stat.dev), version: 0 } }, "the open file's attributes");
    const raw = await post("read", handle, 1, 3);
    assert.equal(raw.headers.get("content-type"), filesystemBytesType);
    assert.deepEqual(new Uint8Array(await raw.arrayBuffer()), Uint8Array.of(0, 7, 128));
    const rejected = await post("write", handle, 1, "AQ==");
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).error.code, "EINVAL");
    assert.deepEqual((await readFile(join(root, "bytes"))).subarray(0, 4), Buffer.of(0, 0, 7, 128));
    assert.equal((await post("closeFile", handle)).status, 200);
    const oversized = request(`${origin}/v1/filesystem`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`, "content-type": filesystemBytesType,
        "content-length": payload.length,
        [filesystemWriteHeader]: JSON.stringify([handle, 0]),
      },
    });
    const received = once(oversized, "response");
    oversized.end();
    const [response] = await received;
    response.resume();
    assert.equal(response.statusCode, 413);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("read-ahead versions detect a ctime change when a rewrite preserves size and mtime", async t => {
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
    assert.ok(Number.isInteger(before.version) && before.version > 0);
    assert.equal((await fs.getattr("/payload")).version, before.version);
    await file.read(0, 5);
    assert.equal((await file.getattr()).version, before.version, "reading does not change the data version");
    const ctime = (await lstat(path)).ctimeMs;
    do {
      await writeFile(path, "after");
      await utimes(path, mtime, mtime);
    } while ((await lstat(path)).ctimeMs === ctime);
    const after = await file.getattr();
    assert.equal(after.ino, before.ino);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.notEqual(after.version, before.version);
    assert.equal((await fs.getattr("/payload")).version, after.version);
  } finally {
    await fs.close();
  }
});

test("bearer filesystem mounts keep distinct claims and close them after abort", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-bearer-mapping-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "index"), "pages");
  const token = "test-filesystem-token";
  await using server = await createFilesystemServer({ root, token });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const controller = new AbortController();
  const fs = openFilesystem(origin, { token, signal: controller.signal });
  const second = openFilesystem(origin, { token });
  const flags = { read: true, write: true, append: false, truncate: false };
  const cache = { mount: {}, cache: 1 }, independent = { mount: {}, cache: 1 };
  try {
    const a = await fs.open("/index", flags), sibling = await fs.open("/index", flags);
    const other = await second.open("/index", flags);
    assert.deepEqual(await a.claimMapping(cache), { status: 0 });
    assert.deepEqual(await sibling.claimMapping(independent), { status: 1 });
    assert.deepEqual(await sibling.claimMapping(cache), { status: 0 });
    assert.deepEqual(await other.claimMapping(cache), { status: 1 });
    await a.close();
    assert.deepEqual(await other.claimMapping(cache), { status: 1 });
    controller.abort();
    await fs.close();
    assert.deepEqual(await other.claimMapping(cache), { status: 0 });
  } finally {
    await Promise.all([fs.close(), second.close()]);
  }
});

test("a provider walk and open answer what a getattr per name and an open then getattr answer, in one request each", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-filesystem-walk-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const deep = ["d1", "d2", "d3", "d4", "d5", "d6", "d7"];
  await mkdir(join(root, ...deep), { recursive: true });
  await writeFile(join(root, ...deep, "leaf"), "leaf bytes");
  await writeFile(join(root, "top"), "top");
  await symlink("d1", join(root, "link"));
  const token = "test-filesystem-token";
  await using server = await createFilesystemServer({ root, token });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const ops = [];
  const fs = openFilesystem(`http://127.0.0.1:${server.address().port}`, { token, fetch(url, init) {
    ops.push(typeof init.body === "string" ? JSON.parse(init.body).op : "bytes");
    return fetch(url, init);
  } });
  t.after(() => fs.close());
  const one = async (run) => {
    ops.length = 0;
    const value = await run();
    assert.equal(ops.length, 1, ops.join());
    return value;
  };
  const failure = run => run().then(() => assert.fail("expected an error"), error => error.code);
  const getattrs = async (base, names) => {
    const found = [];
    for (let at = base, i = 0; i < names.length; i++) {
      at = at === "/" ? `/${names[i]}` : `${at}/${names[i]}`;
      try { found.push(await fs.getattr(at)); }
      catch (error) { if (!found.length) throw error; break; }
      if (found.at(-1).type !== "dir") break;
    }
    return found;
  };
  for (const [base, names] of [["/", ["top"]], ["/", [...deep, "leaf"]], ["/d1/d2", ["d3", "d4"]], ["/", ["d1", "missing", "x"]],
    ["/", ["top", "x"]], ["/", ["link", "d2"]], ["/d1", deep.slice(1)]]) {
    assert.deepEqual(await one(() => fs.walk(base, names)), await getattrs(base, names), `${base} ${names.join("/")}`);
  }
  assert.equal(await failure(() => one(() => fs.walk("/", ["missing", "d1"]))), "ENOENT");
  assert.equal(await failure(() => fs.walk("/top", ["x"])), await failure(() => fs.getattr("/top/x")));
  assert.equal(await failure(() => fs.walk("/link", ["d2"])), "ELOOP", "a walk does not resolve through a symlink");
  for (const names of [[], ["."], [".."], ["a/b"], Array(17).fill("d1")]) {
    assert.equal(await failure(() => fs.walk("/", names)), "EINVAL", JSON.stringify(names));
  }

  const flags = { read: true, write: false, truncate: false, append: false };
  const { file, attr } = await one(() => fs.openAttr(`/${deep.join("/")}/leaf`, flags));
  assert.deepEqual(attr, await file.getattr());
  assert.deepEqual({ ...attr, atimeMs: 0 }, { ...(await fs.getattr(`/${deep.join("/")}/leaf`)), atimeMs: 0 });
  await file.close();
  for (const path of ["/d1", "/link", "/missing"]) {
    assert.equal(await failure(() => fs.openAttr(path, flags)), await failure(() => fs.open(path, flags)), path);
  }
  // Truncation: the attributes of the file after it.
  const truncated = await one(() => fs.openAttr("/top", { read: false, write: true, truncate: true, append: false }));
  assert.equal(truncated.attr.size, 0);
  assert.deepEqual(truncated.attr, await truncated.file.getattr());
  await truncated.file.close();
  // The file at the name when it opens: after a replacement, the new one.
  await writeFile(join(root, "next"), "replacement");
  await rename(join(root, "next"), join(root, "top"));
  const replaced = await fs.openAttr("/top", flags);
  assert.equal(replaced.attr.ino, (await lstat(join(root, "top"), { bigint: true })).ino);
  assert.equal(replaced.attr.size, "replacement".length);
  await replaced.file.close();
});

test("a truncated byte response is an error instead of a successful short read", async () => {
  const fs = openFilesystem("https://example.test", {
    token: "test-token",
    async fetch(_url, init) {
      const { op } = JSON.parse(init.body);
      if (op === "open") return Response.json({ result: { handle: "file", writable: false, attr: openedAttr } });
      if (op === "closeFile") return Response.json({ result: null });
      assert.equal(op, "read");
      return new Response(Uint8Array.of(1, 2), { headers: { "content-type": filesystemBytesType, "content-length": "4" } });
    },
  });
  const file = await fs.open("/file", { read: true, write: false, truncate: false, append: false });
  await assert.rejects(file.read(0, 4), { code: "EPROTO" });
  await fs.close();
});

test("filesystem attributes require a nonzero 9p version", async () => {
  for (const version of [undefined, 0, 1.5, 2 ** 32]) {
    const fs = openFilesystem("https://example.test", {
      token: "test-token",
      async fetch() { return Response.json({ result: { type: "file", version } }); },
    });
    await assert.rejects(fs.getattr("/payload"), { code: "EPROTO" });
  }
});

test("filesystem mutations map empty wire results to the Unkernel void API", async () => {
  const fs = openFilesystem("https://example.test", {
    token: "test-token",
    async fetch(_url, init) {
      const { op } = JSON.parse(init.body);
      return Response.json({ result: op === "open" ? { handle: "file", writable: false, attr: openedAttr } : null });
    },
  });
  assert.equal(await fs.mkdir("/work", 0o700), undefined);
  const file = await fs.open("/work/a", { read: true, write: false, truncate: false, append: false });
  assert.equal(await file.fsync(), undefined);
  await fs.close();
});

test("a client names a creator only to an exporter that shows owners, and works with builds before guest owners", async () => {
  const attributes = { type: "dir", mode: 0o755, version: 1 };
  const creations = async shown => {
    const sent = [];
    const fs = filesystemFromOperations(async (op, args) => {
      if (op === "getattr") return { ...attributes, ...shown };
      sent.push([op, ...args.slice(2)]);
      // The exact counts an older exporter accepts.
      if (!shown && op !== "create" && args.length !== 2) throw Object.assign(new Error("Invalid filesystem operation or arguments"), { code: "EINVAL" });
      return op === "create" ? { handle: "1", writable: true } : null;
    });
    await fs.getattr("/");
    await fs.mkdir("/dir", 0o755, { uid: 5, gid: 6 });
    await fs.symlink("/link", "dir", { uid: 5 });
    await fs.create("/file", 0o600, { append: true, uid: 5, gid: 6 });
    await fs.mkdir("/plain", 0o755);
    return sent;
  };
  assert.deepEqual(await creations(), [["mkdir"], ["symlink"], ["create", { append: true }], ["mkdir"]]);
  assert.deepEqual(await creations({ uid: 1000, gid: 1000 }),
    [["mkdir", { uid: 5, gid: 6 }], ["symlink", { uid: 5 }], ["create", { append: true, uid: 5, gid: 6 }], ["mkdir"]]);
});
