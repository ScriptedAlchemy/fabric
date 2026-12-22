import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cleanStores } from "../src/host-store.ts";

// Test files that run beside this one keep images in the shared machine directory, and cleanup lists what they leave.
process.env.FABRIC_MACHINE_DIR = join(process.env.FABRIC_HOME, "record-store-test-machine");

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

test("digest and image records go seven days after they were written", async t => {
  const { home, write } = await fixture(t);
  const digest = await write("root-digests", `${name}.json`, 8);
  const document = await write("image-documents", name, 8);
  const partial = await write("image-documents", ".00000000-0000-4000-8000-000000000000.partial", 8);
  const kept = [await write("root-digests", `${"b".repeat(64)}.json`, 6), await write("image-documents", "d".repeat(64), 6), await write("image-documents", "notes", 30), await write("root-digests", "notes.json", 30)];
  const link = join(home, "root-digests", `${"c".repeat(64)}.json`);
  await symlink(kept[1], link);
  const preview = await cleanStores(home, true, new Set());
  assert.deepEqual(preview.map(item => item.path).sort(), [digest, document, partial].sort());
  assert.ok(await lstat(digest));
  assert.ok((await cleanStores(home, false, new Set())).every(item => item.action === "removed"));
  for (const path of [digest, document, partial]) await assert.rejects(lstat(path), { code: "ENOENT" });
  for (const path of [...kept, link]) assert.ok(await lstat(path));
});
