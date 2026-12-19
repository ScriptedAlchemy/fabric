import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { copyFile, link, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { diskBacking, DiskBackingError } from "@fabric/guest/disk-backing";
import { cachedRootSource, prepareContainerArchive, prepareRoot } from "@fabric/guest/root-image";
import { tar } from "../../../test/root-tar.mjs";

const skip = process.platform === "linux" ? false : "needs /dev/shm and Linux filesystem types";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-cache-backing-"));
  const memory = await mkdtemp("/dev/shm/fabric-cache-backing-");
  t.after(() => Promise.all([directory, memory].map(path => rm(path, { recursive: true, force: true }))));
  const source = join(directory, "source.tar");
  await writeFile(source, tar([{ path: "etc/hostname", data: "fixture\n" }]));
  let exports = 0;
  const exportArchive = async archive => {
    exports++;
    await copyFile(source, archive);
  };
  return { directory, memory, source, exportArchive, exported: () => exports };
}

test("a root cache that is a link into memory is refused before anything is built, exported or reused", { skip }, async t => {
  const { directory, memory, source, exportArchive, exported } = await fixture(t);
  const cacheDir = join(directory, "roots");
  await symlink(memory, cacheDir);
  assert.match((await diskBacking(cacheDir)).why, /is on tmpfs/);
  assert.equal((await diskBacking(directory)).kind, "disk");
  let builds = 0;
  await assert.rejects(prepareRoot(source, { cacheDir, onBuild: () => { builds++; } }), DiskBackingError);
  await assert.rejects(prepareContainerArchive(`sha256:${"a".repeat(64)}`, "linux/arm64", "app:latest", exportArchive, { cacheDir }), DiskBackingError);
  await assert.rejects(cachedRootSource(source, cacheDir), DiskBackingError);
  assert.equal(builds, 0);
  assert.equal(exported(), 0);
  assert.deepEqual(await readdir(memory), []);
});

test("a linked archive entry or leaf is replaced without following it for cleanup", { skip }, async t => {
  const { directory, memory, exportArchive, exported } = await fixture(t);
  const cacheDir = join(directory, "image-archives");
  const prepare = () => prepareContainerArchive("sha256:" + "a".repeat(64), "linux/arm64", "app:latest", exportArchive, { cacheDir });
  await using first = await prepare();
  assert.equal(first.cache, "miss");
  const [key] = (await readdir(cacheDir)).filter(name => /^[a-f0-9]{64}$/.test(name));
  const entry = join(cacheDir, key), moved = join(directory, "moved");
  await rename(entry, moved);
  await symlink(moved, entry);
  await using second = await prepare();
  assert.equal(second.cache, "miss");
  assert.deepEqual(await readFile(join(moved, "root.tar")), await readFile(first.archive));

  const leaf = join(entry, "root.tar"), target = join(memory, "empty");
  const metadata = join(entry, "archive.json");
  const manifest = JSON.parse(await readFile(metadata, "utf8"));
  await writeFile(target, "");
  await truncate(target, manifest.file.bytes);
  const info = await stat(target, { bigint: true });
  manifest.file = { bytes: Number(info.size), mtimeNs: String(info.mtimeNs), ino: String(info.ino) };
  await writeFile(metadata, JSON.stringify(manifest));
  await rm(leaf);
  await symlink(target, leaf);
  await using third = await prepare();
  assert.equal(third.cache, "miss");
  assert.equal(exported(), 3);
  assert.equal((await diskBacking(third.archive)).kind, "disk");
  assert.equal((await stat(target)).blocks, 0);
  assert.ok((await realpath(third.archive)).startsWith(await realpath(directory)), third.archive);
});

test("a retained archive symlink misses even when it resolves to the original inode on disk", { skip }, async t => {
  const { directory, source, exportArchive, exported } = await fixture(t);
  const cacheDir = join(directory, "image-archives");
  const prepare = () => prepareContainerArchive("sha256:" + "a".repeat(64), "linux/arm64", "app:latest", exportArchive, { cacheDir });
  await using original = await prepare();
  const [key] = (await readdir(cacheDir)).filter(name => /^[a-f0-9]{64}$/.test(name));
  const leaf = join(cacheDir, key, "root.tar"), moved = join(directory, "moved.tar");
  await rename(leaf, moved);
  await symlink(moved, leaf);
  await using rebuilt = await prepare();
  assert.equal(rebuilt.cache, "miss");
  assert.equal(exported(), 2);
  assert.deepEqual(await readFile(moved), await readFile(source));
  assert.deepEqual(await readFile(original.archive), await readFile(source));
  await rm(leaf);
  await link(rebuilt.archive, leaf);
  await using hit = await prepare();
  assert.equal(hit.cache, "hit");
  assert.equal(exported(), 2);
});
