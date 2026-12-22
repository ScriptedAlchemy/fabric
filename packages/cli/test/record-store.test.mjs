import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { prepareContainerArchive } from "@fabric/guest/root-image";
import { tar } from "../../../test/root-tar.mjs";
import { cleanStores } from "../src/host-store.ts";
import { manageCache, storageOverview } from "../src/storage.ts";

const name = "a".repeat(64);

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "fabric-records-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const write = async (directory, file, ageDays) => {
    await mkdir(join(home, directory), { recursive: true, mode: 0o700 });
    const path = join(home, directory, file);
    await writeFile(path, "{}", { mode: 0o600 });
    const at = new Date(Date.now() - ageDays * 86_400_000);
    await utimes(path, at, at);
    return path;
  };
  return { home, write };
}

test("digest records go seven days after they were written", async t => {
  const { home, write } = await fixture(t);
  const digest = await write("root-digests", `${name}.json`, 8);
  const kept = [await write("root-digests", `${"b".repeat(64)}.json`, 6), await write("root-digests", "notes.json", 30)];
  const link = join(home, "root-digests", `${"c".repeat(64)}.json`);
  await symlink(kept[1], link);
  const preview = await cleanStores(home, true, new Set());
  assert.deepEqual(preview.map(item => item.path), [digest]);
  assert.ok(await lstat(digest));
  assert.ok((await cleanStores(home, false, new Set())).every(item => item.action === "removed"));
  await assert.rejects(lstat(digest), { code: "ENOENT" });
  for (const path of [...kept, link]) assert.ok(await lstat(path));
});
