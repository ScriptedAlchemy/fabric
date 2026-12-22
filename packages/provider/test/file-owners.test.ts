import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import fs, { lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { TestContext } from "node:test";
import { createFileOwners } from "../src/file-owners.ts";
import { createExportFileTables } from "../src/file-locks.ts";
import { createFilesystemOperations } from "../src/filesystem-provider.ts";

async function exported(t: TestContext, guestOwners = true) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "fabric-owners-")));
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
  return { root, call, owner, close: () => files.close() };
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
  let begun = 0n;
  const ended: bigint[] = [];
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
    beginFileCreation(_table: bigint, since: bigint) { assert.equal(typeof since, "bigint"); return ++begun; },
    endFileCreation(_table: bigint, creation: bigint) { ended.push(creation); },
  };
  const root = await realpath(await mkdtemp(join(tmpdir(), "fabric-owners-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tables = createExportFileTables(native);
  const owners = tables.openOwners();
  const files = await createFilesystemOperations(root, tables, owners);
  const call = (op: string, ...args: unknown[]) => files.execute({ op, args }, undefined);
  await call("setattr", "/", { uid: 1000, gid: 1000 });
  for (const name of ["a", "b", "d"]) await call("mkdir", `/${name}`, 0o755, { uid: 0, gid: 0 });
  await call("mkdir", "/plain", 0o755, { uid: 1000, gid: 1000 });
  await call("symlink", "/link", "plain", { uid: 0, gid: 0 });
  await call("remove", "/link", false);
  assert.deepEqual(ended, [1n, 2n, 3n, 4n], "lookups need not wait for a file with the usual owner");
  assert.equal(recorded.size, 4, "the engine holds each exception and nothing for the usual owner");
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

/** Hold one creation around the host's system call, before it or before the provider hears of it. */
function hold(t: TestContext, method: "mkdir" | "open", target: string, when: "before" | "after") {
  const reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const original = fs[method] as (...args: any[]) => Promise<unknown>;
  const mocked = t.mock.method(fs, method, async (...args: unknown[]) => {
    if (args[0] !== target) return original(...args);
    if (when === "after") {
      const result = await original(...args);
      reached.resolve();
      await release.promise;
      return result;
    }
    reached.resolve();
    await release.promise;
    return original(...args);
  });
  syncBuiltinESMExports();
  return { reached: reached.promise, release() { mocked.mock.restore(); syncBuiltinESMExports(); release.resolve(); } };
}

/** Let lookups finish during the creation if they do not wait for it. */
const settle = (looks: Promise<unknown>[]) => Promise.race([Promise.all(looks), delay(100)]);

test("nobody sees a new file with another owner than its creator", async t => {
  const { root, call, owner } = await exported(t);
  await call("setattr", "/", { uid: 0, gid: 0 });
  await writeFile(join(root, "old"), "");
  // The host's own spelling rules decide whether this is the same file.
  await writeFile(join(root, "Case"), "");
  const folds = await lstat(join(root, "cASE")).then(() => true, () => false);
  // Older than any clock difference that a creation allows for.
  await delay(50);
  // Every other request here waits for a symlink. Only the engine can meet one early.
  for (const [name, method, op, mode] of [["dir", "mkdir", "mkdir", 0o755], ["file", "open", "create", 0o600]] as const) {
    const held = hold(t, method, join(root, name), "after");
    const creating = call(op, `/${name}`, mode, { ...(op === "create" && append), uid: 5, gid: 6 });
    await Promise.race([held.reached, creating.then(() => assert.fail(`${method} was not held`))]);
    const looks = [owner(`/${name}`), call("walk", "/", [name]).then(([{ uid, gid }]) => [uid, gid]),
      ...(folds ? [owner(`/${name.toUpperCase()}`)] : [])];
    const chown = call("setattr", `/${name}`, { gid: 7 });
    assert.deepEqual(await owner("/old"), [0, 0], "an older file needs no wait");
    await settle([...looks, chown]);
    held.release();
    await creating;
    for (const look of await Promise.all(looks)) assert.ok(look[0] === 5 && (look[1] === 6 || look[1] === 7), `${method}: ${look}`);
    await chown;
    assert.deepEqual(await owner(`/${name}`), [5, 7], "a chown during the creation stays");
  }
});

test("a refused creation gives nobody's file to its creator", async t => {
  const { root, call, owner } = await exported(t);
  await call("setattr", "/", { uid: 0, gid: 0 });
  for (const [who, creator] of [["guest", { uid: 7, gid: 7 }], ["command", { uid: 0, gid: 0 }], ["host", undefined]] as const) {
    const name = `${who}-file`, expected = [creator?.uid ?? 0, creator?.gid ?? 0];
    if (creator) await call("closeFile", (await call("create", `/${name}.tmp`, 0o600, { ...append, ...creator })).handle);
    const held = hold(t, "open", join(root, name), "before");
    const refused = assert.rejects(call("create", `/${name}`, 0o600, { ...append, uid: 5, gid: 6 }), { code: "EEXIST" });
    await held.reached;
    if (creator) await call("link", `/${name}.tmp`, `/${name}`);
    else await writeFile(join(root, name), "");
    const look = owner(`/${name}`);
    await settle([look]);
    held.release();
    await refused;
    assert.deepEqual([await look, await owner(`/${name}`)], [expected, expected], who);
  }
});

test("a stalled creation holds a request for a second in all, and none after the export starts to close", async t => {
  const { root, call, close } = await exported(t);
  await call("setattr", "/", { uid: 0, gid: 0 });
  const held = hold(t, "open", join(root, "stalled"), "before");
  const creating = call("create", "/stalled", 0o600, { ...append, uid: 5, gid: 6 });
  await held.reached;
  await fs.mkdir(join(root, "a", "b", "c"), { recursive: true });
  // Each limit that a request starts, which only the test can reach.
  const limits: { ms: number; expire(): void }[] = [];
  let started = Promise.withResolvers<void>();
  const timers = t.mock.method(globalThis, "setTimeout", ((expire: () => void, ms: number) => {
    limits.push({ ms, expire });
    started.resolve();
  }) as typeof setTimeout);
  try {
    const walk = call("walk", "/", ["a", "b", "c"]);
    await Promise.race([started.promise, walk.then(() => assert.fail("the host's new directories could be the guest's"))]);
    limits[0]!.expire();
    assert.deepEqual((await walk).map((attr: { uid: number }) => attr.uid), [0, 0, 0]);
    assert.equal(limits.length, 1, "three names share one limit");
    assert.equal(Math.round(limits[0]!.ms), 1000);

    started = Promise.withResolvers();
    const look = call("getattr", "/a");
    await Promise.race([started.promise, look.then(() => assert.fail("the lookup did not wait"))]);
    const closing = close();
    assert.equal((await look).uid, 0, "closing lets it answer while the creation is still held");
    held.release();
    await creating.catch(() => {});
    await closing;
  } finally { held.release(); timers.mock.restore(); }
});
