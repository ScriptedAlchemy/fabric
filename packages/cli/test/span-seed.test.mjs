import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { publishSpanSeed } from "../src/span-seed.ts";

const frame = entry => JSON.stringify(entry) + "\n";
const dir = (path, mode = 0o700) => ({ path, kind: "directory", mode });
const roots = frame(dir("tmp", 0o1777)) + frame(dir("var-tmp")) + frame(dir("home"));

async function seed(t, bytes) {
  const scratch = await mkdtemp(join(tmpdir(), "fabric-seed-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const exported = join(scratch, "shared"), staging = join(scratch, "staging");
  await mkdir(exported);
  await writeFile(join(exported, ".seed"), gzipSync(bytes));
  return { scratch, exported, staging };
}

test("a Span seed publishes its complete trees with modes and hard links", async t => {
  const content = "line\n\0last";
  const { exported, staging } = await seed(t, roots + frame(dir("home/config", 0o500)) +
    frame({ path: "home/config/file", kind: "file", mode: 0o640, size: content.length }) + content +
    frame({ path: "home/link", kind: "hardlink", mode: 0o640, target: "home/config/file" }));
  await publishSpanSeed(exported, staging, t.signal);
  assert.deepEqual(await readdir(exported), ["trees"]);
  // The guest chooses the modes inside the trees, setuid included. The directory that holds them stays its owner's alone.
  assert.equal((await stat(join(exported, "trees"))).mode & 0o7777, 0o700);
  const file = join(exported, "trees/home/config/file"), link = join(exported, "trees/home/link");
  assert.equal(await readFile(link, "utf8"), content);
  assert.equal((await stat(link)).ino, (await stat(file)).ino);
  assert.equal((await stat(file)).mode & 0o7777, 0o640);
  assert.equal((await stat(join(exported, "trees/tmp"))).mode & 0o7777, 0o1777);
  assert.equal((await stat(join(exported, "trees/home/config"))).mode & 0o7777, 0o500);
  await fs.chmod(join(exported, "trees/home/config"), 0o700);
});

for (const [name, entries] of [
  ["an escaping path", frame(dir("home/../../created"))],
  ["a symlink parent", frame({ path: "home/link", kind: "symlink", mode: 0o777, target: "../../.." }) + frame(dir("home/link/created"))],
  ["a hard link to a symlink", frame({ path: "home/link", kind: "symlink", mode: 0o777, target: "../outside" }) +
    frame({ path: "home/created", kind: "hardlink", mode: 0o644, target: "home/link" })],
  ["a truncated file", frame({ path: "home/file", kind: "file", mode: 0o640, size: 10 }) + "short"],
]) {
  test(`a Span seed with ${name} leaves the export unpublished`, async t => {
    const { scratch, exported, staging } = await seed(t, roots + entries);
    await assert.rejects(publishSpanSeed(exported, staging, t.signal), /Invalid Span seed archive/);
    assert.deepEqual(await readdir(exported), [".seed"]);
    assert.deepEqual(await readdir(scratch), ["shared", "staging"]);
  });
}

test("cancelling a Span seed after extraction starts leaves the export unpublished", async t => {
  const { exported, staging } = await seed(t, roots + frame(dir("home/next")));
  const stop = new AbortController();
  const original = fs.mkdir;
  t.mock.method(fs, "mkdir", async (path, options) => {
    const result = await original(path, options);
    if (path === join(staging, "home")) stop.abort(new Error("test stopped extraction"));
    return result;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await assert.rejects(publishSpanSeed(exported, staging, stop.signal), /abort|test stopped extraction/i);
  assert.deepEqual(await readdir(exported), [".seed"]);
  assert.deepEqual(await readdir(staging), ["home", "tmp", "var-tmp"]);
});
