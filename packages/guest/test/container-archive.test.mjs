import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import fsPromises, { appendFile, chmod, copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { cachedImages, prepareContainerArchive, removeCachedImage } from "@fabric/guest/root-image";
import { tar } from "../../../test/root-tar.mjs";

const arm = "linux/arm64", amd = "linux/amd64";
const identity = revision => `sha256:${revision.repeat(64)}`;

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-container-archive-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cacheDir = join(directory, "image-archives");
  const source = join(directory, "source.tar");
  await writeFile(source, tar([{ path: "etc/hostname", data: "fixture\n" }]));
  const exported = [];
  const exportArchive = async archive => {
    exported.push(archive);
    await copyFile(source, archive);
  };
  const entries = async () => (await readdir(cacheDir)).filter(name => /^[a-f0-9]{64}$/.test(name));
  const leftovers = async () => (await readdir(cacheDir)).filter(name => !/^[a-f0-9]{64}(\.build\.lock)?$/.test(name));
  return { cacheDir, source, exported, exportArchive, entries, leftovers };
}

/** Counts reads of retained archives. A root's digest and size come from reading the whole archive. */
function countArchiveReads(t) {
  const reads = [];
  const original = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (path, ...rest) => {
    if (String(path).endsWith("root.tar")) reads.push(String(path));
    return original(path, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return reads;
}

test("an image ID and platform are exported and read once, and a retag or another platform is prepared anew", async t => {
  const { cacheDir, source, exported, exportArchive, entries } = await fixture(t);
  const expected = createHash("sha256").update(await readFile(source)).digest("hex");
  await using first = await prepareContainerArchive(identity("a"), arm, "app:latest", exportArchive, { cacheDir });
  assert.equal(first.cache, "miss");
  assert.equal(first.root.sha256, expected);
  assert.equal(first.root.archiveBytes, (await readFile(source)).length);
  assert.deepEqual(await readFile(first.archive), await readFile(source));

  const reads = countArchiveReads(t);
  await using second = await prepareContainerArchive(identity("a"), arm, "app:latest", exportArchive, { cacheDir });
  assert.equal(second.cache, "hit");
  assert.deepEqual(second.root, first.root);
  assert.notEqual(second.archive, first.archive);
  assert.equal(exported.length, 1);
  assert.deepEqual(reads, [], "a hit reads no archive");

  await using other = await prepareContainerArchive(identity("a"), amd, "app:latest", exportArchive, { cacheDir });
  assert.equal(other.cache, "miss");
  assert.equal(exported.length, 2);
  assert.equal((await entries()).length, 2);

  await writeFile(source, tar([{ path: "etc/hostname", data: "retagged\n" }]));
  await using retagged = await prepareContainerArchive(identity("b"), arm, "app:latest", exportArchive, { cacheDir });
  assert.equal(retagged.cache, "miss");
  assert.equal(exported.length, 3);
  assert.notEqual(retagged.root.sha256, first.root.sha256);
  assert.equal((await entries()).length, 3, "the leased archive stays discoverable until cleanup");
  assert.equal(createHash("sha256").update(await readFile(first.archive)).digest("hex"), expected);
  await using again = await prepareContainerArchive(identity("a"), arm, "app:latest", exportArchive, { cacheDir });
  assert.equal(again.cache, "hit");
  assert.equal(exported.length, 3);
});

test("concurrent callers share one export", async t => {
  const { cacheDir, source, exported, leftovers } = await fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const exportArchive = async archive => {
    exported.push(archive);
    entered.resolve();
    await release.promise;
    await copyFile(source, archive);
  };
  const first = prepareContainerArchive(identity("a"), arm, "app", exportArchive, { cacheDir });
  await entered.promise;
  const second = prepareContainerArchive(identity("a"), arm, "app", exportArchive, { cacheDir });
  release.resolve();
  await using a = await first;
  await using b = await second;
  assert.deepEqual([a.cache, b.cache], ["miss", "hit"]);
  assert.deepEqual(a.root, b.root);
  assert.equal(exported.length, 1);
  await a[Symbol.asyncDispose]();
  await b[Symbol.asyncDispose]();
  assert.deepEqual(await leftovers(), []);
});

test("a missing or damaged retained archive is exported again", async t => {
  const { cacheDir, exported, exportArchive, entries } = await fixture(t);
  const prepare = () => prepareContainerArchive(identity("a"), arm, "app", exportArchive, { cacheDir });
  const entry = async () => join(cacheDir, (await entries())[0]);
  await (await prepare())[Symbol.asyncDispose]();
  await rm(join(await entry(), "root.tar"));
  await using missing = await prepare();
  assert.equal(missing.cache, "miss");
  const tarPath = join(await entry(), "root.tar");
  await chmod(tarPath, 0o600);
  await appendFile(tarPath, Buffer.alloc(512));
  await using grown = await prepare();
  assert.equal(grown.cache, "miss");
  await writeFile(join(await entry(), "archive.json"), "{");
  await using unreadable = await prepare();
  assert.equal(unreadable.cache, "miss");
  assert.equal(exported.length, 4);
  await using intact = await prepare();
  assert.equal(intact.cache, "hit");
  assert.equal(exported.length, 4);
});

test("a cancelled or failed export leaves nothing a later run takes for an archive", async t => {
  const { cacheDir, source, exported, exportArchive, leftovers, entries } = await fixture(t);
  const stop = new AbortController(), reason = new Error("export cancelled");
  await assert.rejects(prepareContainerArchive(identity("a"), arm, "app", async archive => {
    await writeFile(archive, "partial");
    stop.abort(reason);
    throw reason;
  }, { cacheDir, signal: stop.signal }), error => error === reason);
  assert.deepEqual(await leftovers(), []);
  assert.deepEqual(await entries(), []);
  await assert.rejects(prepareContainerArchive(identity("a"), arm, "app", async archive => {
    await writeFile(archive, "not a tar archive, padded to a block".padEnd(1024, " "));
  }, { cacheDir }), { name: "RootArchiveError" });
  assert.deepEqual(await leftovers(), []);
  assert.deepEqual(await entries(), []);
  await using prepared = await prepareContainerArchive(identity("a"), arm, "app", exportArchive, { cacheDir });
  assert.equal(prepared.cache, "miss");
  assert.deepEqual(await readFile(prepared.archive), await readFile(source));
  assert.equal(exported.length, 1);
});

async function archiveOwner(t, cacheDir, source, revision, mode) {
  const module = new URL("../src/root-image.ts", import.meta.url);
  const actor = `
    import { prepareContainerArchive } from ${JSON.stringify(module.href)};
    import { readFile, writeFile } from "node:fs/promises";
    const [cacheDir, source, identity, mode] = process.argv.slice(1);
    // The listener keeps the promise reachable. Otherwise garbage collection closes the staged file and ends this process.
    const hold = path => { process.send(path); return new Promise(release => process.on("message", release)); };
    const lease = await prepareContainerArchive(identity, "linux/arm64", identity, async path => {
      await writeFile(path, await readFile(source));
      if (mode === "partial") await hold(path);
    }, { cacheDir });
    await hold(lease.archive);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", actor, cacheDir, source, identity(revision), mode],
    { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const ended = once(child, "exit");
  t.after(async () => { child.kill("SIGKILL"); await ended; });
  const [path] = await Promise.race([once(child, "message"), ended.then(status => { throw new Error(`archive owner exited (${status})`); })]);
  return { path, async kill() {
    child.kill("SIGKILL");
    assert.deepEqual(await ended, [null, "SIGKILL"]);
  } };
}

test("cache hits and concurrent clean recover killed lease holders while preserving other hard links", async t => {
  const { cacheDir, source, exportArchive } = await fixture(t);
  const home = dirname(cacheDir);
  const dead = await archiveOwner(t, cacheDir, source, "a", "pin");
  assert.equal((await cachedImages(home))[0].pinned, true);
  await dead.kill();
  const [preview] = await cachedImages(home);
  assert.equal(preview.pinned, false);
  await lstat(dead.path);
  {
    await using hit = await prepareContainerArchive(identity("a"), arm, "a", () => assert.fail("hit exported twice"), { cacheDir });
    assert.equal(hit.cache, "hit");
    await assert.rejects(lstat(dead.path), { code: "ENOENT" });
    assert.equal(await removeCachedImage(home, preview), false);
  }

  const cleaning = await archiveOwner(t, cacheDir, source, "a", "pin");
  await cleaning.kill();
  const shared = join(home, "private.tar");
  await link(cleaning.path, shared);
  const [protectedEntry] = await cachedImages(home);
  assert.equal(protectedEntry.pinned, true);
  assert.equal(await removeCachedImage(home, protectedEntry), false);
  {
    await using hit = await prepareContainerArchive(identity("a"), arm, "a", exportArchive, { cacheDir });
    assert.equal(hit.cache, "hit");
    await assert.rejects(lstat(cleaning.path), { code: "ENOENT" });
    assert.deepEqual(await readFile(shared), await readFile(source));
  }
  await rm(shared);

  const last = await archiveOwner(t, cacheDir, source, "a", "pin");
  await last.kill();
  const [idle] = await cachedImages(home);
  assert.equal(idle.pinned, false);
  const attempts = await Promise.all([removeCachedImage(home, idle), removeCachedImage(home, idle)]);
  assert.deepEqual(attempts.sort(), [false, true]);
  await assert.rejects(lstat(last.path), { code: "ENOENT" });
  await assert.rejects(lstat(idle.path), { code: "ENOENT" });
});

test("clean inventories an interrupted export only after its owner dies", async t => {
  const { cacheDir, source, exportArchive } = await fixture(t);
  const home = dirname(cacheDir);
  const writing = await archiveOwner(t, cacheDir, source, "a", "partial");
  assert.deepEqual(await cachedImages(home), []);
  await writing.kill();
  const snapshot = await readdir(cacheDir);
  const [abandoned] = await cachedImages(home);
  assert.equal(abandoned.artifact, "partial");
  assert.equal(abandoned.path, dirname(writing.path));
  assert.ok(abandoned.bytes > 0);
  assert.deepEqual(await readFile(writing.path), await readFile(source));
  assert.deepEqual(await readdir(cacheDir), snapshot);
  const shared = join(home, "shared-partial.tar");
  await link(writing.path, shared);
  assert.equal(await removeCachedImage(home, abandoned), false);
  assert.equal((await cachedImages(home))[0].pinned, true);
  assert.deepEqual(await readFile(shared), await readFile(source));
  await rm(shared);
  const [fresh] = await cachedImages(home);
  const attempts = await Promise.all([removeCachedImage(home, fresh), removeCachedImage(home, fresh)]);
  assert.deepEqual(attempts.sort(), [false, true]);
  await assert.rejects(lstat(writing.path), { code: "ENOENT" });

  const second = await archiveOwner(t, cacheDir, source, "b", "partial");
  await second.kill();
  await using built = await prepareContainerArchive(identity("b"), arm, "b", exportArchive, { cacheDir });
  assert.equal(built.cache, "miss");
  await assert.rejects(lstat(second.path), { code: "ENOENT" });
});

test("an unreadable manifest or an unverified staging identity leaves other entries reclaimable", async t => {
  const { cacheDir, source, exportArchive } = await fixture(t);
  const home = dirname(cacheDir);
  for (const revision of ["a", "b", "c"]) {
    await using lease = await prepareContainerArchive(identity(revision), arm, revision, exportArchive, { cacheDir });
  }
  const entries = await cachedImages(home);
  const [unreadable, damaged, replaced] = entries;
  const metadata = join(unreadable.path, "archive.json");
  const original = fsPromises.open;
  t.mock.method(fsPromises, "open", async (path, ...args) => {
    if (path === metadata) throw Object.assign(new Error("unreadable fixture"), { code: "EACCES", path });
    return original(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const paths = [];
  assert.deepEqual((await cachedImages(home, path => paths.push(path))).map(entry => entry.path), [damaged.path, replaced.path]);
  assert.deepEqual(paths, [metadata]);
  assert.equal(await removeCachedImage(home, unreadable), false);

  const rebuild = async entry => {
    const { reference } = JSON.parse(await readFile(join(entry.path, "archive.json"), "utf8"));
    await using lease = await prepareContainerArchive(identity(reference), arm, reference, exportArchive, { cacheDir });
    assert.equal(lease.cache, "miss");
  };
  const stale = join(damaged.path, "root.tar");
  await chmod(stale, 0o600);
  await appendFile(stale, "damage on the original inode");
  await rebuild(damaged);
  const foreign = join(replaced.path, "root.tar");
  await rename(foreign, join(home, "old.tar"));
  await writeFile(foreign, await readFile(source));
  await rebuild(replaced);
  const oldPartial = join(cacheDir, `${basename(damaged.path)}.2147483647.${randomUUID()}.partial`);
  await mkdir(oldPartial);
  await writeFile(join(oldPartial, "root.tar"), "unproved partial");
  const writing = await archiveOwner(t, cacheDir, source, "d", "partial");
  await writing.kill();
  await rename(writing.path, join(home, "old-partial.tar"));
  await writeFile(writing.path, "foreign partial replacement");

  paths.length = 0;
  const after = await cachedImages(home, path => paths.push(path));
  const artifacts = after.filter(entry => entry.artifact);
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].artifact, "unverified");
  assert.ok(artifacts[0].path.startsWith(damaged.path + "."));
  assert.ok(paths.some(path => path.startsWith(replaced.path + ".") && path.endsWith(".unverified")));
  assert.ok(paths.includes(oldPartial));
  assert.ok(paths.includes(dirname(writing.path)));
  assert.equal(await removeCachedImage(home, artifacts[0]), true);
  await assert.rejects(lstat(artifacts[0].path), { code: "ENOENT" });
  assert.equal(await readFile(writing.path, "utf8"), "foreign partial replacement");
  const abandoned = paths.find(path => path.startsWith(replaced.path + ".") && path.endsWith(".unverified"));
  assert.deepEqual(await readFile(join(abandoned, "root.tar")), await readFile(source));
  await lstat(metadata);
});

test("a superseded archive remains reclaimable after its lease owner dies", async t => {
  const { cacheDir, source, exportArchive } = await fixture(t);
  const owner = await archiveOwner(t, cacheDir, source, "a", "pin");
  await using replacement = await prepareContainerArchive(identity("b"), arm, identity("a"), exportArchive, { cacheDir });
  await lstat(owner.path);
  await owner.kill();
  const home = dirname(cacheDir);
  const old = (await cachedImages(home)).find(entry => !entry.pinned);
  assert.ok(old);
  assert.equal(await removeCachedImage(home, old), true);
  await assert.rejects(lstat(owner.path), { code: "ENOENT" });
  await lstat(replacement.archive);
});
