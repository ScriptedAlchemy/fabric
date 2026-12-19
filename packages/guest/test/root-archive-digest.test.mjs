import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, readdir, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspectRootArchive } from "@fabric/guest/root-image";
import { tar } from "../../../test/root-tar.mjs";

function countReads(t, archive) {
  const original = fs.createReadStream;
  let reads = 0;
  const mocked = t.mock.method(fs, "createReadStream", (path, ...rest) => {
    if (path === archive) reads++;
    return original(path, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
  return () => reads;
}

test("a root archive's digest is read once per version of the file and recomputed after any change", async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "fabric-root-digest-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const archive = join(directory, "root.tar"), digests = join(directory, "root-digests");
  await writeFile(archive, tar([{ path: "version", data: "one" }]));
  const reads = countReads(t, archive);

  const first = await inspectRootArchive(archive, t.signal, digests);
  assert.equal(reads(), 1);
  assert.deepEqual(await inspectRootArchive(archive, t.signal, digests), first);
  assert.equal(reads(), 1, "a cache hit does not read the archive");
  const [record] = await readdir(digests);
  assert.equal((await stat(join(digests, record))).mode & 0o777, 0o600);

  // The same size and timestamps with other bytes still change the file's version.
  const before = await stat(archive);
  await writeFile(archive, tar([{ path: "version", data: "two" }]));
  await utimes(archive, before.atime, before.mtime);
  const rewritten = await inspectRootArchive(archive, t.signal, digests);
  assert.equal(reads(), 2);
  assert.equal(rewritten.archiveBytes, first.archiveBytes);
  assert.notEqual(rewritten.sha256, first.sha256);

  const replacement = join(directory, "replacement.tar");
  await writeFile(replacement, tar([{ path: "version", data: "one" }]));
  await rename(replacement, archive);
  assert.equal((await inspectRootArchive(archive, t.signal, digests)).sha256, first.sha256);
  assert.equal(reads(), 3);

  await writeFile(join(digests, record), "{\"format\":1}");
  assert.equal((await inspectRootArchive(archive, t.signal, digests)).sha256, first.sha256);
  assert.equal(reads(), 4, "an unreadable record is ignored");
  assert.equal((await inspectRootArchive(archive, t.signal)).sha256, first.sha256);
  assert.equal(reads(), 5, "without a digest directory every call reads the archive");
});
