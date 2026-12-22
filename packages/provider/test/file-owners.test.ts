import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { createExportFileTables } from "../src/file-locks.ts";
import { createFilesystemOperations } from "../src/filesystem-provider.ts";

async function exported(t: TestContext, guestOwners = true) {
  const root = await mkdtemp(join(tmpdir(), "fabric-owners-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tables = createExportFileTables();
  const owners = guestOwners ? tables.openOwners() : undefined;
  const files = await createFilesystemOperations(root, tables, owners);
  t.after(() => files.close());
  const call = (op: string, ...args: unknown[]) => files.execute({ op, args }, undefined) as Promise<any>;
  const owner = async (path: string) => {
    const { uid, gid } = await call("getattr", path);
    return [uid, gid];
  };
  return { root, call, owner };
}

const append = { append: false };
const reading = { read: true, write: false, truncate: false, append: false };

test("files keep the owners guests give them through every attribute answer, rename and link", async t => {
  const { root, call, owner } = await exported(t);
  await writeFile(join(root, "host"), "");
  assert.deepEqual(await owner("/host"), [undefined, undefined], "no guest has named an owner yet");
  await call("setattr", "/", { uid: 1000, gid: 1000 });
  assert.deepEqual(await owner("/"), [1000, 1000]);
  assert.deepEqual(await owner("/host"), [1000, 1000], "the root's first owner has the files the host creates");

  const { handle } = await call("create", "/file", 0o600, { ...append, uid: 0, gid: 0 });
  await call("mkdir", "/dir", 0o755, { uid: 7, gid: 8 });
  await call("symlink", "/link", "file", { uid: 9, gid: 9 });
  assert.deepEqual(await owner("/file"), [0, 0]);
  assert.deepEqual(await owner("/dir"), [7, 8]);
  assert.deepEqual(await owner("/link"), [9, 9]);

  await call("fileSetattr", handle, { gid: 5 });
  assert.equal((await call("fileGetattr", handle)).gid, 5);
  assert.deepEqual(await owner("/file"), [0, 5], "a new group keeps the user");
  await call("setattr", "/link", { uid: 3 });
  assert.deepEqual(await owner("/link"), [3, 9]);
  assert.deepEqual(await owner("/file"), [0, 5], "a link's owner is its own");

  await call("link", "/file", "/dir/hard");
  await call("rename", "/file", "/moved");
  const [dir, hard] = await call("walk", "/", ["dir", "hard"]);
  assert.deepEqual([dir.uid, hard.uid, hard.gid], [7, 0, 5]);
  assert.equal((await call("open", "/moved", reading)).attr.gid, 5);
  await call("remove", "/moved", false);
  assert.deepEqual(await owner("/dir/hard"), [0, 5], "the other name keeps the owner");
  await call("closeFile", handle);

  await call("setattr", "/", { uid: 0, gid: 0 });
  assert.deepEqual(await owner("/"), [0, 0]);
  assert.deepEqual(await owner("/host"), [1000, 1000], "a later chown of the root changes only the root");
  const info = await lstat(join(root, "dir"));
  assert.equal(info.uid, process.getuid!(), "the host's owner stays");
});

test("a removed or replaced file leaves no owner for its inode number", async t => {
  const removed: string[] = [];
  const recorded = new Map<string, number[]>();
  const native = {
    newLockOwner: () => 1n, releaseFileLocks() {}, fileLock() { throw new Error("unexpected lock"); },
    newFileOwners: () => 4n, setDefaultFileOwner() {}, releaseFileOwners() { recorded.clear(); },
    setFileOwner(table: bigint, _device: bigint, inode: bigint, uid: number, gid: number) {
      assert.equal(table, 4n);
      recorded.set(String(inode), [uid, gid]);
    },
    removeFileOwner(_table: bigint, _device: bigint, inode: bigint) { removed.push(String(inode)); recorded.delete(String(inode)); },
  };
  const root = await mkdtemp(join(tmpdir(), "fabric-owners-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tables = createExportFileTables(native);
  const owners = tables.openOwners();
  const files = await createFilesystemOperations(root, tables, owners);
  const call = (op: string, ...args: unknown[]) => files.execute({ op, args }, undefined);
  await call("setattr", "/", { uid: 1000, gid: 1000 });
  for (const name of ["a", "b", "d"]) await call("mkdir", `/${name}`, 0o755, { uid: 0, gid: 0 });
  await call("mkdir", "/plain", 0o755, { uid: 1000, gid: 1000 });
  assert.equal(recorded.size, 3, "the engine holds each exception and nothing for the usual owner");
  const replaced = String((await lstat(join(root, "b"))).ino), gone = String((await lstat(join(root, "d"))).ino);
  await call("rename", "/a", "/b");
  await call("remove", "/d", true);
  assert.deepEqual(removed, [replaced, gone]);
  await assert.rejects(call("remove", "/missing", false), { code: "ENOENT" });
  assert.equal(recorded.size, 1);
  await files.close();
  owners.close();
  assert.equal(recorded.size, 0);
});

test("an export without guest owners reports none and ignores a guest's chown", async t => {
  const { root, call, owner } = await exported(t, false);
  await call("mkdir", "/dir", 0o755, { uid: 0, gid: 0 });
  await call("setattr", "/dir", { uid: 0, gid: 0, mode: 0o700 });
  assert.deepEqual(await owner("/dir"), [undefined, undefined]);
  assert.equal((await lstat(join(root, "dir"))).mode & 0o777, 0o700);
  await assert.rejects(call("setattr", "/", { uid: 0, gid: 0 }), { code: "EBUSY" });
  await assert.rejects(call("mkdir", "/bad", 0o755, { uid: -1 }), { code: "EINVAL" });
  await assert.rejects(call("mkdir", "/bad", 0o755), { code: "EINVAL" }, "a creator is always sent");
});
