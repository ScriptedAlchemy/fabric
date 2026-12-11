import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { appendFile, chmod, copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareContainerArchive } from "@fabric/guest/root-image";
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
  // The retag replaced the earlier ID's entry for this reference and platform. Its leases still read their bytes.
  assert.equal((await entries()).length, 2);
  assert.equal(createHash("sha256").update(await readFile(first.archive)).digest("hex"), expected);
  await using again = await prepareContainerArchive(identity("a"), arm, "app:latest", exportArchive, { cacheDir });
  assert.equal(again.cache, "miss");
  assert.equal(exported.length, 4);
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
