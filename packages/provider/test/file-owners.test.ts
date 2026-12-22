import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { createFileOwners } from "../src/file-owners.ts";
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
  assert.deepEqual(await owner("/host"), [1000, 1000], "every file shows an owner before a guest names one");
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

test("a client that names no creator leaves the usual owner", async t => {
  const { call, owner } = await exported(t);
  await call("setattr", "/", { uid: 7, gid: 7 });
  await call("mkdir", "/dir", 0o755);
  await call("symlink", "/link", "dir");
  const { handle } = await call("create", "/file", 0o600, append);
  await call("closeFile", handle);
  for (const path of ["/dir", "/link", "/file"]) assert.deepEqual(await owner(path), [7, 7]);
  await assert.rejects(call("mkdir", "/more", 0o755, {}, {}), { code: "EINVAL" });
  await assert.rejects(call("remove", "/dir", true, {}), { code: "EINVAL" }, "only a creation names a creator");
});

test("a record never applies to a later file with the same inode number", () => {
  const owners = createFileOwners();
  const file = (birthtimeNs: bigint, nlink = 1) => ({ dev: 1n, ino: 2n, nlink, birthtimeNs });
  owners.setRoot({ dev: 1n, ino: 1n }, { uid: 0, gid: 0 });
  owners.set(file(100n), { uid: 5, gid: 6 });
  assert.deepEqual([owners.of(file(100n)).uid, owners.of(file(101n)).uid], [5, 0], "a host process removed and created it");
  assert.equal(owners.of(file(50n)).uid, 5, "a birth time that macOS moved back is still the same file");
  owners.set(file(101n), { gid: 9 });
  assert.deepEqual([owners.of(file(101n)).uid, owners.of(file(101n)).gid], [0, 9], "a new group does not revive the old user");

  owners.unlink(file(101n));
  owners.set(file(101n, 0), { uid: 12 });
  assert.equal(owners.of(file(101n, 0)).uid, 12, "an open file without a name can change hands");
  assert.equal(owners.of(file(102n)).uid, 0, "the next file with its number is untouched");

  const undated = { dev: 1n, ino: 3n, nlink: 1 };
  owners.set(undated, { uid: 5, gid: 5 });
  owners.unlink(undated);
  assert.equal(owners.of(undated).uid, 0, "without birth times only the unlink can end a record");
  owners.close();
});

test("an open file keeps its owner after its last name is gone", async t => {
  const { call, owner } = await exported(t);
  await call("setattr", "/", { uid: 0, gid: 0 });
  const { handle } = await call("create", "/file", 0o600, { ...append, uid: 5, gid: 6 });
  await call("remove", "/file", false);
  const shown = async () => { const { uid, gid } = await call("fileGetattr", handle); return [uid, gid]; };
  assert.deepEqual(await shown(), [5, 6]);
  await call("fileSetattr", handle, { uid: 12 });
  assert.deepEqual(await shown(), [12, 6]);
  await call("mkdir", "/file", 0o755, { uid: 3, gid: 3 });
  await call("setattr", "/file", { mtimeMs: 1000 });
  assert.deepEqual(await owner("/file"), [3, 3], "backdating keeps the owner");
  await call("closeFile", handle);
});

test("the engine's records follow removals and stay bounded", async t => {
  const removed: string[] = [];
  const recorded = new Map<string, number[]>();
  const native = {
    newLockOwner: () => 1n, releaseFileLocks() {}, fileLock() { throw new Error("unexpected lock"); },
    newFileOwners: () => 4n, setDefaultFileOwner() {}, releaseFileOwners() { recorded.clear(); },
    setFileOwner(table: bigint, device: bigint, inode: bigint, birth: bigint, uid: number, gid: number) {
      assert.equal(table, 4n);
      assert.equal(typeof birth, "bigint");
      // A fresh disk gives real files the small inode numbers this test makes up for device 99.
      recorded.set(`${device}:${inode}`, [uid, gid]);
    },
    removeFileOwner(_table: bigint, device: bigint, inode: bigint) { removed.push(`${device}:${inode}`); recorded.delete(`${device}:${inode}`); },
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
  await call("rename", "/a", "/b");
  await call("remove", "/d", true);
  await assert.rejects(call("remove", "/missing", false), { code: "ENOENT" });
  assert.deepEqual(removed, [], "a file without a name can still be open");
  for (let ino = 1n; ino <= 4100n; ino++) {
    const file = { dev: 99n, ino, birthtimeNs: 1n };
    owners.set(file, { uid: 5, gid: 5 });
    owners.unlink(file);
  }
  assert.equal(recorded.size, 4097, "one named file and the newest 4096 without a name");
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
});
