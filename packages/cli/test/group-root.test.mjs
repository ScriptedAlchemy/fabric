import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import nodeFs, { readdirSync } from "node:fs";
import fs from "node:fs/promises";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareContainerArchive } from "@fabric/guest/root-image";
import { ambientTmpdir } from "../../../test/ambient-tmpdir.mjs";
import { tar } from "../../../test/root-tar.mjs";
import { prepareGroupRoot } from "../src/group-root.ts";

const sha256 = data => createHash("sha256").update(data).digest("hex");

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-group-root-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, "source"), home = join(directory, "home");
  await mkdir(source);
  const platform = "linux/arm64", reference = "fixture:latest";
  return { directory, source, home, async image(entries, revision = "a", user) {
    const identity = `sha256:${revision.repeat(64)}`;
    await using retained = await prepareContainerArchive(identity, platform, reference, archive => writeFile(archive, tar(entries)),
      { cacheDir: join(home, "image-archives"), signal: t.signal });
    return { identity, platform, reference, user };
  } };
}

test("groups append a deterministic indexed workspace and reuse it until workspace or image contents change", async t => {
  const { directory, source, home, image } = await fixture(t);
  const base = await image([{ path: "image-file", data: "base contents" }]);
  const branch = `branch-${"é".repeat(60)}`, target = `/literal/../${"a".repeat(120)}`;
  const nested = join(source, branch), file = join(nested, "run"), hardlink = join(source, "hardlink");
  await mkdir(nested);
  await chmod(nested, 0o751);
  await writeFile(file, "hello");
  await chmod(file, 0o741);
  await link(file, hardlink);
  await symlink(target, join(source, "link"));
  await writeFile(join(source, "z-empty"), "");
  const sourceMode = Number((await lstat(source)).mode) & 0o777;

  const first = await prepareGroupRoot(base, source, t.signal, home);
  await using firstLease = first.prepared;
  assert.equal(first.prepared.cache, "miss");
  assert.deepEqual(first.baseline, new Map([
    [branch, { kind: "directory", mode: 0o751 }],
    [`${branch}/run`, { kind: "file", mode: 0o741, sha256: sha256("hello"), size: 5 }],
    ["hardlink", { kind: "file", mode: 0o741, sha256: sha256("hello"), size: 5 }],
    ["link", { kind: "symlink", target }],
    ["z-empty", { kind: "file", mode: (await lstat(join(source, "z-empty"))).mode & 0o777, sha256: sha256(""), size: 0 }],
  ]));
  const composite = await readFile(first.prepared.archive);
  assert.equal(first.prepared.root.sha256, sha256(composite));
  assert.equal(first.prepared.root.archiveBytes, composite.length);
  assert.equal(first.digest, sha256(composite.subarray(tar([{ path: "image-file", data: "base contents" }]).length - 1024)));

  const extracted = join(directory, "extracted");
  await mkdir(extracted);
  execFileSync("tar", ["-xpf", first.prepared.archive, "-C", extracted]);
  assert.equal(await readFile(join(extracted, "image-file"), "utf8"), "base contents");
  const workspace = join(extracted, "workspace");
  assert.equal((await lstat(workspace)).mode & 0o777, sourceMode);
  assert.equal((await lstat(join(workspace, branch))).mode & 0o777, 0o751);
  assert.equal((await lstat(join(workspace, branch, "run"))).mode & 0o777, 0o741);
  assert.equal(await readFile(join(workspace, branch, "run"), "utf8"), "hello");
  assert.equal(await readFile(join(workspace, "hardlink"), "utf8"), "hello");
  assert.notEqual((await lstat(join(workspace, "hardlink"))).ino, (await lstat(join(workspace, branch, "run"))).ino);
  assert.equal(await readlink(join(workspace, "link")), target);

  const date = new Date("2019-01-01T00:00:00Z");
  await utimes(file, date, date);
  const warm = await prepareGroupRoot(base, source, t.signal, home);
  await using warmLease = warm.prepared;
  assert.equal(warm.prepared.cache, "hit");
  assert.equal(warm.digest, first.digest);
  assert.deepEqual(warm.baseline, first.baseline);
  assert.deepEqual(await readFile(warm.prepared.archive), composite);

  await writeFile(file, "world");
  const changed = await prepareGroupRoot(base, source, t.signal, home);
  await using changedLease = changed.prepared;
  assert.equal(changed.prepared.cache, "miss");
  assert.notEqual(changed.digest, first.digest);
  assert.notEqual(changed.prepared.root.sha256, first.prepared.root.sha256);
  assert.equal(changed.baseline.get("hardlink").sha256, sha256("world"));
  assert.deepEqual(await readFile(first.prepared.archive), composite, "the earlier lease survives replacement");

  const retagged = await image([{ path: "image-file", data: "new base contents" }], "b");
  const afterRetag = await prepareGroupRoot(retagged, source, t.signal, home);
  await using retaggedLease = afterRetag.prepared;
  assert.equal(afterRetag.prepared.cache, "miss");
  assert.equal(afterRetag.digest, changed.digest);
  assert.notEqual(afterRetag.prepared.root.sha256, changed.prepared.root.sha256);
});

test("groups refuse any image entry for /workspace, including implicit parents and extended names", async t => {
  const { source, home, image } = await fixture(t);
  for (const [entry, revision] of [
    [{ path: "./workspace", type: "symlink", target: "/other" }, "a"],
    [{ path: ".//./workspace/child" }, "b"],
    [{ path: "truncated", pax: { path: `./workspace/${"x".repeat(120)}` } }, "c"],
  ]) {
    const base = await image([entry], revision);
    await assert.rejects(prepareGroupRoot(base, source, t.signal, home), /already contains \/workspace/);
  }
  const names = await readdir(join(home, "group-archives"));
  assert.ok(names.every(name => name.endsWith(".build.lock")), `unexpected retained files: ${names}`);
});

test("groups give the workspace to the image user, including a bare UID's passwd group", async t => {
  const { source, home, image } = await fixture(t);
  const entries = [{ path: "etc/passwd", data: "builder:x:1000:1500:Builder:/home/builder:/bin/sh\n" }];
  const base = await image(entries, "a", "1000");
  const first = await prepareGroupRoot(base, source, t.signal, home);
  await using firstLease = first.prepared;
  const header = (await readFile(first.prepared.archive)).subarray(tar(entries).length - 1024);
  assert.equal(header.toString("ascii", 0, 9), "workspace");
  assert.equal(Number.parseInt(header.toString("ascii", 108, 116), 8), 1000);
  assert.equal(Number.parseInt(header.toString("ascii", 116, 124), 8), 1500);
  const explicit = await prepareGroupRoot({ ...base, user: "3000000:4000000" }, source, t.signal, home);
  await using explicitLease = explicit.prepared;
  const wide = (await readFile(explicit.prepared.archive)).subarray(tar(entries).length - 1024);
  assert.equal(wide.readUInt32BE(108), 0x80000000);
  assert.equal(wide.readUInt32BE(112), 3000000);
  assert.equal(wide.readUInt32BE(116), 0x80000000);
  assert.equal(wide.readUInt32BE(120), 4000000);
  await assert.rejects(prepareGroupRoot({ ...base, user: "builder:wheel" }, source, t.signal, home), /Unsupported image user/);
});

test("groups refuse special files and detect edits to workspace files that were already read", async t => {
  const { source, home, image } = await fixture(t);
  const base = await image([{ path: "image-file", data: "fixture" }]);
  const fifo = join(source, "fifo");
  execFileSync("mkfifo", [fifo]);
  await assert.rejects(prepareGroupRoot(base, source, t.signal, home), /"fifo" is a special file/);
  await rm(fifo);

  const input = join(source, "a-input");
  await writeFile(input, "before");
  const old = new Date("2019-01-01T00:00:00Z");
  await utimes(input, old, old);
  await symlink("a-input", join(source, "z-link"));
  const original = fs.readlink;
  t.mock.method(fs, "readlink", async (path, ...args) => {
    if (path.endsWith("/z-link")) await writeFile(input, "edited");
    return original(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await assert.rejects(prepareGroupRoot(base, source, t.signal, home), /"a-input" changed during the snapshot/);
  assert.equal(await readFile(input, "utf8"), "edited");
});

test("an interrupted group snapshot releases its base archive and can be retried", async t => {
  const { source, home, image } = await fixture(t);
  const base = await image([{ path: "image-file", data: "fixture" }]);
  await symlink("literal-target", join(source, "link"));
  const cancel = new AbortController(), reason = new Error("snapshot cancelled");
  const original = fs.readlink;
  const read = t.mock.method(fs, "readlink", (path, ...args) => {
    if (path.endsWith("/link")) cancel.abort(reason);
    return original(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await assert.rejects(prepareGroupRoot(base, source, cancel.signal, home), error => error === reason);
  assert.ok((await readdir(join(home, "image-archives"))).every(name => !name.endsWith(".pin")));
  await assert.rejects(lstat(join(home, "group-archives")), { code: "ENOENT" });

  read.mock.restore();
  syncBuiltinESMExports();
  const result = await prepareGroupRoot(base, source, t.signal, home);
  await using lease = result.prepared;
  assert.equal(result.prepared.cache, "miss");
  assert.deepEqual(result.baseline.get("link"), { kind: "symlink", target: "literal-target" });
});

test("a sticky-bit-only change invalidates the workspace root", async t => {
  const { source, home, image } = await fixture(t);
  const base = await image([{ path: "base", data: "base" }]);
  const shared = join(source, "shared");
  await mkdir(shared);
  await chmod(shared, 0o1777);
  const first = await prepareGroupRoot(base, source, t.signal, home);
  await using lease = first.prepared;
  assert.equal(first.baseline.get("shared").mode, 0o1777);
  await chmod(shared, 0o777);
  const second = await prepareGroupRoot(base, source, t.signal, home);
  await using next = second.prepared;
  assert.notEqual(first.digest, second.digest);
});

test("incremental roots reuse only matching local files and rebase structural or large edits", async t => {
  const { source, home, image } = await fixture(t);
  const base = await image([{ path: "base", data: "base" }]);
  const file = join(source, "input");
  await writeFile(file, "one");
  const capture = async () => {
    const result = await prepareGroupRoot(base, source, t.signal, home, true);
    await result.prepared[Symbol.asyncDispose]();
    return result;
  };
  const first = await capture();
  const warm = await capture();
  assert.equal(warm.digest, first.digest);
  assert.equal(warm.edits, undefined);
  await writeFile(file, "two");
  const next = await capture();
  assert.equal(next.prepared.root.sha256, first.prepared.root.sha256);
  assert.equal(next.prepared.cache, "hit");
  assert.notEqual(next.digest, first.digest);
  assert.deepEqual(next.edits, [{ path: "input", base64: "dHdv" }]);
  assert.equal(next.baseline.get("input").sha256, sha256("two"));
  await writeFile(file, "");
  assert.deepEqual((await capture()).edits, [{ path: "input", base64: "" }]);
  await writeFile(file, "one");
  assert.equal((await capture()).digest, first.digest);
  await writeFile(file, Buffer.alloc(48 * 1024 + 1));
  const large = await capture();
  assert.equal(large.edits, undefined);
  assert.notEqual(large.prepared.root.sha256, first.prepared.root.sha256);
  await chmod(file, 0o751);
  assert.equal((await capture()).baseline.get("input").mode, 0o751);
  await rm(file);
  await symlink("other", file);
  assert.equal((await capture()).baseline.get("input").kind, "symlink");
  await rm(file);
  assert.equal((await capture()).baseline.size, 0);
});

test("incremental capture tolerates cache eviction and never rereads unchanged file contents", async t => {
  const { source, home, image } = await fixture(t);
  const base = await image([{ path: "base", data: "base" }]);
  const stable = join(source, "stable");
  const file = join(source, "edit");
  await writeFile(stable, "keep");
  await writeFile(file, "before");
  const capture = async () => {
    const snapshot = await prepareGroupRoot(base, source, t.signal, home, true);
    await snapshot.prepared[Symbol.asyncDispose]();
    return snapshot;
  };
  await capture();
  const original = fs.open;
  const opened = [];
  t.mock.method(fs, "open", (path, ...args) => {
    opened.push(path);
    return original(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const saved = (await lstat(file)).mtime;
  await writeFile(file, "edited");
  await utimes(file, saved, saved);
  const edited = await capture();
  assert.equal(edited.edits[0].base64, Buffer.from("edited").toString("base64"));
  assert.equal(opened.some(path => path.endsWith("/stable")), false);
  const cache = join(home, "group-archives");
  for (const name of await readdir(cache)) {
    if (/^[0-9a-f]{64}$/.test(name)) await rm(join(cache, name), { recursive: true });
  }
  const rebuilt = await capture();
  assert.equal(rebuilt.edits, undefined);
  assert.equal(rebuilt.digest, edited.digest);
  assert.equal(rebuilt.prepared.cache, "miss");
  assert.ok(opened.some(path => path.endsWith("/stable")));
  const index = (await readdir(cache)).find(name => name.endsWith(".index"));
  await writeFile(join(cache, index), "incomplete");
  assert.equal((await capture()).digest, edited.digest);
});

test("groups stage the workspace tar under the home, not the ambient temporary directory", async t => {
    const { source, home, image } = await fixture(t);
    const base = await image([{ path: "base", data: "base" }]);
    await writeFile(join(source, "input"), "staged on disk");
    const memory = await ambientTmpdir(t, "fabric-group-tmpdir-");
    const opened = [];
    const original = nodeFs.createWriteStream;
    t.mock.method(nodeFs, "createWriteStream", (path, ...args) => {
      opened.push({ path: String(path), ambient: readdirSync(memory) });
      return original(path, ...args);
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const result = await prepareGroupRoot(base, source, t.signal, home);
    await using lease = result.prepared;
    const staging = join(await realpath(home), "staging", "groups");
    const tars = opened.filter(({ path }) => path.endsWith("workspace.tar"));
    assert.equal(tars.length, 1, `one workspace tar was written. Opened: ${opened.map(({ path }) => path).join(", ")}`);
    assert.ok(tars[0].path.startsWith(staging + "/"), `${tars[0].path} was not under the home's staging root ${staging}`);
    assert.deepEqual(tars[0].ambient, [], "the ambient temporary directory was empty as the tar was opened");
    assert.deepEqual(await readdir(memory), [], "and nothing was staged there afterwards");
    assert.deepEqual(await readdir(join(home, "staging", "groups")), [], "the scratch directory is removed after the snapshot");
  });

test("groups refuse a workspace and the staging root or caches that contain each other, before creating anything", async t => {
  const { directory, home, image } = await fixture(t);
  const base = await image([{ path: "base", data: "base" }]);
  await assert.rejects(prepareGroupRoot(base, directory, t.signal, home), /must not contain each other/);
  await assert.rejects(lstat(join(home, "staging")), { code: "ENOENT" });
  const inside = join(home, "group-archives", "checkout");
  await mkdir(inside, { recursive: true });
  await writeFile(join(inside, "input"), "input");
  await assert.rejects(prepareGroupRoot(base, inside, t.signal, home), /must not contain each other/);
  await assert.rejects(lstat(join(home, "staging")), { code: "ENOENT" });
});

test("groups refuse a staging leaf that links into the workspace, though the staging root above it is outside",
  async t => {
    const { directory, home, image } = await fixture(t);
    const base = await image([{ path: "base", data: "base" }]);
    const workspace = join(directory, "workspace");
    await mkdir(workspace);
    await mkdir(join(home, "staging"));
    await symlink(workspace, join(home, "staging", "groups"));
    await assert.rejects(prepareGroupRoot(base, workspace, t.signal, home), /must not contain each other/);
    assert.deepEqual(await readdir(workspace), []);
});
