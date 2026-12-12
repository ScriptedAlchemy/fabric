import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFilesystemOperations } from "@fabric/provider/filesystem-provider";

test("the export owner chooses the append offset for concurrent handles", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-append-owner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = await createFilesystemOperations(root);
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
  const files = await createFilesystemOperations(root);
  t.after(() => files.close());
  const access = { scope: "member-a", mode: "rw", expiresAt: Date.now() + 60_000 };
  await files.execute({ op: "create", args: ["/lock", 0o644] }, access);
  const openArgs = ["/lock", { read: true, write: true, truncate: false, append: false }];
  const a = await files.execute({ op: "open", args: openArgs }, access);
  const bAccess = { scope: "member-b", mode: "rw", expiresAt: Date.now() + 60_000 };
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


test("a read-only mount grant refuses append opens and write lock requests", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-readonly-semantics-"));
  const files = await createFilesystemOperations(root);
  t.after(async () => {
    await files.close();
    await rm(root, { recursive: true, force: true });
  });
  const created = await files.execute({ op: "create", args: ["/input", 0o644] }, undefined);
  await files.execute({ op: "closeFile", args: [created.handle] }, undefined);
  const access = { scope: "snapshot", mode: "ro", expiresAt: Date.now() + 60_000 };
  const flags = { read: true, write: false, append: false, truncate: false };
  await assert.rejects(files.execute({ op: "open", args: ["/input", { ...flags, write: true, append: true }] }, access), { code: "EROFS" });
  const { handle } = await files.execute({ op: "open", args: ["/input", flags] }, access);
  await assert.rejects(files.execute({ op: "lockFile", args: [handle, { type: 1, block: false, start: 0, length: 0, procId: 9 }] }, access),
    { code: "EROFS" });
});
