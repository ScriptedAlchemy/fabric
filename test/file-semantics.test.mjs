import "./private-home.mjs";
import { createExportFileTables } from "@fabric/provider/file-locks";
import assert from "node:assert/strict";
import { link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFilesystemOperations } from "@fabric/provider/filesystem-provider";

test("the export owner chooses the append offset for concurrent handles", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-append-owner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = await createFilesystemOperations(root, createExportFileTables());
  t.after(() => files.close());
  const first = await files.execute({ op: "create", args: ["/log", 0o644, { append: true }] }, undefined);
  const openArgs = ["/log", { read: true, write: true, truncate: false, append: true }];
  const second = await files.execute({ op: "open", args: openArgs }, undefined);
  const record = i => Buffer.from(`${String(i).padStart(4, "0")}\n`);
  await Promise.all(Array.from({ length: 32 }, (_, i) =>
    files.execute({ op: "write", args: [i % 2 ? second.handle : first.handle, 0, record(i)] }, undefined)));
  const bytes = await readFile(join(root, "log"));
  assert.equal(bytes.length, 32 * 5);
  const records = bytes.toString("utf8").trim().split("\n").sort();
  assert.deepEqual(records, Array.from({ length: 32 }, (_, i) => String(i).padStart(4, "0")).sort());
  await files.execute({ op: "closeFile", args: [first.handle] }, undefined);
  await files.execute({ op: "closeFile", args: [second.handle] }, undefined);
  const positional = await files.execute({ op: "open", args: ["/log", { ...openArgs[1], append: false }] }, undefined);
  await files.execute({ op: "write", args: [positional.handle, 0, Buffer.from("HEAD")] }, undefined);
  assert.deepEqual(await readFile(join(root, "log")), Buffer.concat([Buffer.from("HEAD"), bytes.subarray(4)]));
});

test("export owner locks conflict, share reads, unlock and release with a scope", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-lock-owner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = await createFilesystemOperations(root, createExportFileTables());
  t.after(() => files.close());
  const access = { scope: "member-a", mode: "rw" };
  await files.execute({ op: "create", args: ["/lock", 0o644] }, access);
  const openArgs = ["/lock", { read: true, write: true, truncate: false, append: false }];
  const a = await files.execute({ op: "open", args: openArgs }, access);
  const bAccess = { scope: "member-b", mode: "rw" };
  const b = await files.execute({ op: "open", args: openArgs }, bAccess);
  const request = { type: 1, block: false, start: 0, length: 0, procId: 100 };
  assert.deepEqual(await files.execute({ op: "lockFile", args: [a.handle, request] }, access), { status: 0 });
  assert.deepEqual(await files.execute({ op: "lockFile", args: [b.handle, request] }, bAccess), { status: 1 });
  assert.deepEqual(await files.execute({ op: "getLock", args: [b.handle, { type: 1, start: 0, length: 0, procId: 200 }] }, bAccess),
    { type: 1, start: 0, length: 0, procId: 100, clientId: "member-a" });
  await files.execute({ op: "lockFile", args: [a.handle, { ...request, type: 2, start: 10, length: 10 }] }, access);
  assert.deepEqual(await files.execute({ op: "lockFile", args: [b.handle, { ...request, start: 10, length: 10 }] }, bAccess), { status: 0 });
  assert.deepEqual(await files.execute({ op: "lockFile", args: [b.handle, { ...request, start: 20 }] }, bAccess), { status: 1 });
  await files.execute({ op: "lockFile", args: [a.handle, { ...request, type: 2 }] }, access);
  assert.deepEqual(await files.execute({ op: "lockFile", args: [b.handle, request] }, bAccess), { status: 0 });
  await files.closeScope("member-b");
  assert.deepEqual(await files.execute({ op: "lockFile", args: [a.handle, request] }, access), { status: 0 });
  await files.closeScope("member-a");
});

test("the export owner grants shared writable mappings of a file to one guest page cache at a time", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-mapping-owner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = await createFilesystemOperations(root, createExportFileTables());
  t.after(() => files.close());
  const member = scope => ({ scope, mode: "rw", expiresAt: Date.now() + 60_000 });
  const [a, b] = [member("member-a"), member("member-b")];
  const flags = { read: true, write: true, truncate: false, append: false };
  const created = await files.execute({ op: "create", args: ["/index", 0o644] }, a);
  await link(join(root, "index"), join(root, "index-link"));
  await writeFile(join(root, "other"), "unrelated");
  const open = async (access, path = "/index") => (await files.execute({ op: "open", args: [path, flags] }, access)).handle;
  const claim = (access, handle, cache) => files.execute({ op: "claimMapping", args: [handle, { cache }] }, access);
  const close = (access, handle) => files.execute({ op: "closeFile", args: [handle] }, access);
  const [first, second, alias, peer, peerAlias, unrelated] =
    [created.handle, await open(a), await open(a, "/index-link"), await open(b), await open(b, "/index-link"), await open(b, "/other")];

  const reader = await files.execute({ op: "open", args: ["/index", { ...flags, write: false }] }, a);
  await assert.rejects(claim(a, reader.handle, 1), { code: "EBADF" });
  assert.deepEqual(await claim(b, peer, 1), { status: 0 }, "the rejected reader holds nothing");
  await close(b, peer);
  const contender = await open(b);

  assert.deepEqual(await claim(a, first, 1), { status: 0 });
  assert.deepEqual(await claim(a, first, 1), { status: 0 }, "asking again changes nothing");
  assert.deepEqual(await claim(a, second, 1), { status: 0 }, "a second open file of the same page cache holds its own claim");
  assert.deepEqual(await claim(b, contender, 1), { status: 1 }, "another mount is another page cache, whatever number its guest gave");
  assert.deepEqual(await claim(b, peerAlias, 9), { status: 1 }, "a hard link is the same file");
  assert.deepEqual(await claim(a, alias, 2), { status: 1 }, "one mount holds a second page cache for a hard link");
  assert.deepEqual(await claim(b, unrelated, 1), { status: 0 }, "another file is not claimed");

  const whole = { type: 1, block: false, start: 0, length: 0, procId: 1 };
  assert.deepEqual(await files.execute({ op: "lockFile", args: [contender, whole] }, b), { status: 0 });
  assert.deepEqual(await files.execute({ op: "lockFile", args: [first, whole] }, a), { status: 1 });
  assert.deepEqual(await files.execute({ op: "lockFile", args: [contender, { ...whole, type: 2 }] }, b), { status: 0 });
  assert.deepEqual(await files.execute({ op: "lockFile", args: [first, whole] }, a), { status: 0 });
  assert.deepEqual(await claim(b, contender, 1), { status: 1 }, "the holder's lock and unlock leave the claim standing");
  assert.deepEqual(await files.execute({ op: "lockFile", args: [first, { ...whole, type: 2 }] }, a), { status: 0 });
  assert.deepEqual(await claim(b, contender, 1), { status: 1 });

  await close(a, first);
  assert.deepEqual(await claim(b, contender, 1), { status: 1 }, "the sibling still maps the file");
  await close(a, second);
  assert.deepEqual(await claim(b, contender, 1), { status: 0 }, "the last close hands the file over");
  assert.deepEqual(await claim(a, alias, 2), { status: 1 }, "the mount that released it must now wait");
  const third = await open(a);
  assert.deepEqual(await claim(a, third, 1), { status: 1 }, "a refused request leaves no claim behind");
  assert.deepEqual(await claim(b, peerAlias, 1), { status: 0 });
  await close(b, peerAlias);
  assert.deepEqual(await claim(a, third, 1), { status: 1 });

  await files.closeScope("member-b");
  assert.deepEqual(await claim(a, third, 1), { status: 0 });
  await assert.rejects(claim(b, contender, 1), { code: "EBADF" }, "a closed mount cannot claim");

  for (const cache of [0, -1, 1.5, 2 ** 32, "1", undefined, { cache: 1 }]) {
    await assert.rejects(claim(a, third, cache), { code: "EINVAL" }, String(cache));
  }
  await assert.rejects(files.execute({ op: "claimMapping", args: [third, 1] }, a), { code: "EINVAL" });
  await assert.rejects(files.execute({ op: "claimMapping", args: [third, { cache: 1, type: 1 }] }, a), { code: "EINVAL" }, "a field the owner does not know");
  await assert.rejects(files.execute({ op: "claimMapping", args: [third, { cache: 1, mount: "0123456789abcdef0123456789abcdef" }] }, a),
    { code: "EINVAL" }, "a mount with a grant does not name itself");
  const readOnly = { scope: "reader", mode: "ro", expiresAt: Date.now() + 60_000 };
  const { handle } = await files.execute({ op: "open", args: ["/index", { ...flags, write: false }] }, readOnly);
  await assert.rejects(claim(readOnly, handle, 1), { code: "EROFS" });
  await files.closeScope("member-a");
});

test("mounts without a grant name themselves when they claim a mapping", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-mapping-unbound-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = await createFilesystemOperations(root, createExportFileTables());
  t.after(() => files.close());
  const flags = { read: true, write: true, truncate: false, append: false };
  const created = await files.execute({ op: "create", args: ["/index", 0o644] }, undefined);
  const open = async () => (await files.execute({ op: "open", args: ["/index", flags] }, undefined)).handle;
  const claim = (handle, mount, cache = 1) => files.execute({ op: "claimMapping", args: [handle, { cache, mount }] }, undefined);
  const [one, two] = ["0123456789abcdef0123456789abcdef", "fedcba9876543210fedcba9876543210"];
  const [first, second, other] = [created.handle, await open(), await open()];
  assert.deepEqual(await claim(first, one), { status: 0 });
  assert.deepEqual(await claim(second, one), { status: 0 }, "a second open file of the same page cache");
  assert.deepEqual(await claim(other, two), { status: 1 });
  assert.deepEqual(await claim(other, one, 2), { status: 1 });
  for (const mount of [undefined, "", "member-a", 1, `${one}x`, "0123456789abcdef0123456789abcdef-0"]) {
    await assert.rejects(claim(other, mount), { code: "EINVAL" }, String(mount));
  }
  await files.execute({ op: "closeFile", args: [first] }, undefined);
  await files.execute({ op: "closeFile", args: [second] }, undefined);
  assert.deepEqual(await claim(other, two), { status: 0 });
  const bound = { scope: "member-a", mode: "rw", expiresAt: Date.now() + 60_000 };
  const { handle } = await files.execute({ op: "open", args: ["/index", flags] }, bound);
  await assert.rejects(files.execute({ op: "claimMapping", args: [handle, { cache: 1, mount: two }] }, bound), { code: "EINVAL" },
    "the owner knows a bound mount by its grant, so a name on the request is a protocol error");
  assert.deepEqual(await files.execute({ op: "claimMapping", args: [handle, { cache: 1 }] }, bound), { status: 1 },
    "and that binding is the page cache the claim is weighed against");
});

test("a mapped file keeps its claim while its guest sends nothing", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-mapping-idle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const files = await createFilesystemOperations(root, createExportFileTables());
  t.after(() => files.close());
  const member = scope => ({ scope, mode: "rw", expiresAt: Date.now() + 24 * 60 * 60_000 });
  const [a, b] = [member("member-a"), member("member-b")];
  const flags = { read: true, write: true, truncate: false, append: false };
  const mapped = await files.execute({ op: "create", args: ["/index", 0o644] }, a);
  const idle = await files.execute({ op: "open", args: ["/index", flags] }, a);
  const peer = await files.execute({ op: "open", args: ["/index", flags] }, b);
  assert.deepEqual(await files.execute({ op: "claimMapping", args: [mapped.handle, { cache: 1 }] }, a), { status: 0 });
  t.mock.timers.tick(31 * 60_000);
  await assert.rejects(files.execute({ op: "fileGetattr", args: [idle.handle] }, a), { code: "EBADF" });
  const again = await files.execute({ op: "open", args: ["/index", flags] }, b);
  assert.deepEqual(await files.execute({ op: "claimMapping", args: [again.handle, { cache: 1 }] }, b), { status: 1 });
  assert.equal((await files.execute({ op: "fileGetattr", args: [mapped.handle] }, a)).type, "file");
  await assert.rejects(files.execute({ op: "fileGetattr", args: [peer.handle] }, b), { code: "EBADF" });
});


test("a read-only mount grant refuses append opens and write lock requests", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-readonly-semantics-"));
  const files = await createFilesystemOperations(root, createExportFileTables());
  t.after(async () => {
    await files.close();
    await rm(root, { recursive: true, force: true });
  });
  const created = await files.execute({ op: "create", args: ["/input", 0o644] }, undefined);
  await files.execute({ op: "closeFile", args: [created.handle] }, undefined);
  const access = { scope: "snapshot", mode: "ro" };
  const flags = { read: true, write: false, append: false, truncate: false };
  await assert.rejects(files.execute({ op: "open", args: ["/input", { ...flags, write: true, append: true }] }, access), { code: "EROFS" });
  const { handle } = await files.execute({ op: "open", args: ["/input", flags] }, access);
  await assert.rejects(files.execute({ op: "lockFile", args: [handle, { type: 1, block: false, start: 0, length: 0, procId: 9 }] }, access),
    { code: "EROFS" });
});
