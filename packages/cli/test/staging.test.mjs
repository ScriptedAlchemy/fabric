import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stagingDirectory, stagingPath } from "../src/staging.ts";
import { UsageError } from "../src/usage.ts";

const memory = process.platform === "linux" && await lstat("/dev/shm").then(() => true, () => false);

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-staging-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("staging lives under the caller's home, is private and is reused", async t => {
  const home = await fixture(t);
  const first = await stagingDirectory(home, "span");
  assert.equal(first, join(await realpath(home), "staging", "span"), "the staging path is the real one, with no link left in it");
  assert.equal((await lstat(first)).mode & 0o777, 0o700);
  assert.equal(await stagingDirectory(home, "span"), first);
  assert.deepEqual((await readdir(join(home, "staging"))).sort(), ["span"]);
});

test("a home on a memory filesystem is refused by name, and nothing is created", { skip: !memory && "needs /dev/shm" }, async t => {
  const home = await mkdtemp("/dev/shm/fabric-staging-memory-");
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(stagingDirectory(home, "span"),
    error => error instanceof UsageError &&
      /^Fabric cannot stage files in \/dev\/shm\/fabric-staging-memory-\S*\/staging\/span: \/dev\/shm\/fabric-staging-memory-\S* is on tmpfs\. Set FABRIC_HOME to a directory on a local disk\.$/.test(error.message));
  assert.deepEqual(await readdir(home), []);
});

test("a symlink alias of a memory filesystem is refused through its real path", { skip: !memory && "needs /dev/shm" }, async t => {
  const home = await fixture(t);
  const target = await mkdtemp("/dev/shm/fabric-staging-alias-");
  t.after(() => rm(target, { recursive: true, force: true }));
  await symlink(target, join(home, "alias"));
  await assert.rejects(stagingDirectory(join(home, "alias"), "span"), /is on tmpfs\. Set FABRIC_HOME/);
  assert.deepEqual(await readdir(target), []);
});

test("a symlink alias of a disk directory is accepted and resolves to the real directory", async t => {
  const home = await fixture(t);
  const real = join(home, "real");
  await mkdir(real);
  await symlink(real, join(home, "alias"));
  const staged = await stagingDirectory(join(home, "alias"), "span");
  assert.equal(await realpath(staged), join(await realpath(real), "staging", "span"));
  assert.deepEqual(await readdir(join(home, "alias")), ["staging"]);
});

test("a staging leaf that points at a memory filesystem is refused, though the home is on disk",
  { skip: !memory && "needs /dev/shm" }, async t => {
    const home = await fixture(t);
    const target = await mkdtemp("/dev/shm/fabric-staging-leaf-");
    t.after(() => rm(target, { recursive: true, force: true }));
    await mkdir(join(home, "staging"));
    await symlink(target, join(home, "staging", "span"));
    await assert.rejects(stagingDirectory(home, "span"), /is on tmpfs\. Set FABRIC_HOME/);
    assert.deepEqual(await readdir(target), []);
  });

test("a staging leaf that becomes a link to a memory filesystem as it is created is refused at the leaf",
  { skip: !memory && "needs /dev/shm" }, async t => {
    const home = await fixture(t);
    const target = await mkdtemp("/dev/shm/fabric-staging-race-");
    t.after(() => rm(target, { recursive: true, force: true }));
    const original = fs.mkdir;
    t.mock.method(fs, "mkdir", async (path, ...args) => {
      await original(path, ...args);
      if (String(path).endsWith(join("staging", "span"))) {
        await rm(path, { recursive: true, force: true });
        await symlink(target, path);
      }
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    await assert.rejects(stagingDirectory(home, "span"), /is on tmpfs\. Set FABRIC_HOME/);
    assert.deepEqual(await readdir(target), []);
  });

test("a filesystem that nothing ties to a disk is refused as unverified, with the evidence that is missing", { skip: process.platform !== "linux" && "needs Linux" },
  async t => {
    const home = await fixture(t);
    await symlink("/proc", join(home, "proc"));
    await assert.rejects(stagingDirectory(join(home, "proc"), "span"), error => error instanceof UsageError &&
      /^Fabric cannot stage files in \/proc\/staging\/span: nothing shows that they would reach a disk: \/proc is on a filesystem of type 0x9fa0, which is not a known disk filesystem\. Set FABRIC_HOME/.test(error.message));
  });

test("a home given by a relative path is staged under the directory it names", async t => {
  const home = await fixture(t);
  const previous = process.cwd();
  process.chdir(home);
  t.after(() => process.chdir(previous));
  assert.equal(stagingPath("lab/.a", "span"), join(await realpath(home), "lab/.a/staging/span"));
  assert.equal(await stagingDirectory("lab/.a", "span"), join(await realpath(home), "lab/.a/staging/span"));
});

test("a home that is a file, or has a file above it, is refused with that file named, and nothing is created beside it", async t => {
  const home = await fixture(t);
  const file = join(home, "taken");
  await writeFile(file, "not a directory");
  for (const path of [file, join(file, "home"), join(file, "deeper", "home")]) {
    await assert.rejects(stagingDirectory(path, "span"), error => error instanceof UsageError &&
      error.message === `Fabric cannot stage files under ${join(path, "staging", "span")}: ${file} is not a directory.`);
  }
  assert.deepEqual(await readdir(home), ["taken"]);
});

test("a home that does not exist yet is resolved from its nearest existing ancestor", async t => {
  const home = await fixture(t);
  const nested = join(home, "a", "b");
  const staged = await stagingDirectory(nested, "groups");
  assert.equal(staged, join(await realpath(nested), "staging", "groups"));
  assert.equal((await lstat(staged)).mode & 0o777, 0o700);
});

test("a staging label is a single path segment", async t => {
  const home = await fixture(t);
  for (const label of ["", "..", "a/b", ".", "a\\b"]) {
    await assert.rejects(stagingDirectory(home, label), TypeError);
  }
  assert.deepEqual(await readdir(home), []);
});

test("a home whose ancestor cannot be searched is refused without creating anything",
  { skip: process.getuid?.() === 0 && "root opens any file" }, async t => {
    const home = await fixture(t);
    const locked = join(home, "locked");
    await mkdir(locked);
    await chmod(locked, 0o000);
    try {
      await assert.rejects(stagingDirectory(join(locked, "home"), "span"), error => error instanceof UsageError &&
        error.message.includes(locked) && error.cause?.code === "EACCES");
    } finally {
      await chmod(locked, 0o700);
    }
    assert.deepEqual(await readdir(locked), []);
  });
