import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { access, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { jobCaches } from "@fabric/provider/job-caches";
import { cleanStores } from "../src/host-store.ts";

const signal = AbortSignal.timeout(60_000);

/** One entry of a pax tar, as the job launcher and GNU tar write an overlay's upper directory. */
function entry(name, { type = "0", data = "", link = "", mode = 0o644, major = 0, minor = 0, records = {}, time = 0 } = {}) {
  const block = (name, type, size, link = "") => {
    const header = Buffer.alloc(512);
    header.write(name.slice(0, 100), 0);
    for (const [value, at] of [[mode, 100], [0, 108], [0, 116], [size, 124], [time, 136], [major, 329], [minor, 337]]) {
      header.write(value.toString(8).padStart(at === 124 || at === 136 ? 11 : 7, "0"), at);
    }
    header.write(type, 156);
    header.write(link.slice(0, 100), 157);
    header.write("ustar\x0000", 257);
    header.fill(32, 148, 156);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148);
    return header;
  };
  const padded = bytes => Buffer.concat([bytes, Buffer.alloc((512 - bytes.length % 512) % 512)]);
  const pax = Object.entries({ ...name.length > 100 && { path: name }, ...records }).map(([key, value]) => {
    const rest = Buffer.byteLength(` ${key}=${value}\n`);
    let length = rest;
    while (length !== rest + String(length).length) length = rest + String(length).length;
    return `${length} ${key}=${value}\n`;
  }).join("");
  const body = Buffer.from(data);
  return Buffer.concat([...pax ? [block("pax", "x", Buffer.byteLength(pax)), padded(Buffer.from(pax))] : [],
    block(name, type, body.length, link), padded(body)]);
}
const directory = (name, options) => entry(name, { type: "5", mode: 0o755, ...options });
const deleted = name => entry(name, { type: "3" });

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(process.env.FABRIC_HOME, "job-caches-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const machine = join(home, "machine"), caches = jobCaches(machine, { floorBytes: 0 });
  const open = (submitter = "me", project = "https://host/repo", name = "pnpm") => caches.open(project, name, submitter, signal);
  let count = 0;
  const archive = async (...entries) => {
    const path = join(home, `changes-${++count}.tar`);
    await writeFile(path, Buffer.concat([...entries, Buffer.alloc(1024)]));
    return path;
  };
  /** One job that keeps what these entries change. */
  const keep = async (...entries) => {
    const cache = await open();
    try { await cache.keep(await archive(...entries), signal); }
    finally { await cache.close(); }
  };
  const read = async (cache, name) => readFile(join(cache.directory, name), "utf8");
  return { home, machine, caches, open, archive, keep, read };
}

async function versions(machine) {
  const [cache] = await readdir(join(machine, "caches"));
  return readdir(join(machine, "caches", cache, "versions"));
}

test("a job reads the last kept version, and keeping applies what its overlay holds", async t => {
  const { open, keep, read, machine } = await fixture(t);
  const empty = await open();
  assert.deepEqual(await readdir(empty.directory), []);
  await empty.close();
  await assert.rejects(access(empty.directory), { code: "ENOENT" });
  const long = "l".repeat(150);
  await keep(directory("./"), directory("./v3/"), entry("./v3/a", { data: "one" }), entry("v3/b", { data: "two" }), entry(`v3/${long}`, { data: "long" }),
    entry("v3/hard", { type: "1", link: "v3/a" }), entry("v3/soft", { type: "2", link: "/etc/passwd" }), directory("old"), entry("old/x", { data: "x" }),
    directory("swapped"), entry("swapped/inside", { data: "i" }));
  const first = await open();
  assert.equal(await read(first, "v3/a"), "one");
  assert.equal(await read(first, `v3/${long}`), "long");
  assert.equal(await readlink(join(first.directory, "v3/soft")), "/etc/passwd");
  assert.equal((await lstat(join(first.directory, "v3/hard"))).ino, (await lstat(join(first.directory, "v3/a"))).ino);

  // A change, a deletion, a new directory in place of an old one, and a file in place of a directory.
  await keep(directory("v3"), entry("v3/a", { data: "changed" }), deleted("v3/b"), directory("old", { records: { "SCHILY.xattr.trusted.overlay.opaque": "y" } }),
    entry("old/y", { data: "y" }), entry("swapped", { data: "file now" }));
  const second = await open();
  assert.equal(await read(second, "v3/a"), "changed");
  assert.equal(await read(second, "v3/hard"), "one");
  assert.equal(await read(second, "swapped"), "file now");
  await assert.rejects(access(join(second.directory, "v3/b")), { code: "ENOENT" });
  assert.deepEqual(await readdir(join(second.directory, "old")), ["y"]);
  // The version a job reads stays as it was until the job ends, and unchanged files are shared.
  assert.equal(await read(first, "v3/a"), "one");
  assert.equal(await read(first, "v3/b"), "two");
  assert.equal((await lstat(join(first.directory, `v3/${long}`))).ino, (await lstat(join(second.directory, `v3/${long}`))).ino);
  assert.equal((await versions(machine)).length, 2);
  await first.close();
  await second.close();
  assert.equal((await versions(machine)).length, 1);
});

test("of two jobs that keep at once, the last wins whole", async t => {
  const { open, keep, archive, read } = await fixture(t);
  await keep(entry("base", { data: "base" }));
  const one = await open(), two = await open();
  await one.keep(await archive(entry("one", { data: "1" })), signal);
  await two.keep(await archive(entry("two", { data: "2" })), signal);
  const after = await open();
  assert.deepEqual((await readdir(after.directory)).toSorted(), ["base", "two"]);
  await Promise.all([one, two, after].map(cache => cache.close()));
});

test("a submitter, a project and a name each have their own cache", async t => {
  const { open, keep } = await fixture(t);
  await keep(entry("secret", { data: "mine" }));
  for (const other of [await open("someone else"), await open("me", "https://host/other"), await open("me", "https://host/repo", "bazel")]) {
    assert.deepEqual(await readdir(other.directory), []);
    await other.close();
  }
  await assert.rejects(open("me", "p", "../x"), /lowercase/);
});

test("an archive from a job cannot reach outside its cache or change an older version", async t => {
  const { home, open, keep, archive, read } = await fixture(t);
  const outside = join(home, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "file"), "host");
  await keep(entry("kept", { data: "kept" }), entry("out", { type: "2", link: outside }), directory("dir"), entry("dir/f", { data: "f" }));
  const cache = await open();
  const refused = async (why, ...entries) => assert.rejects(cache.keep(await archive(...entries), signal), why);
  await refused(/unsafe name/, entry("../escape", { data: "x" }));
  await refused(/unsafe name/, entry("/abs", { data: "x" }));
  await refused(/unsafe name/, entry("a", { records: { path: "dir/../../escape" }, data: "x" }));
  await refused(/not a directory/, entry("out/file", { data: "stolen" }));
  await refused(/not a directory/, entry("new", { type: "2", link: outside }), entry("new/file", { data: "stolen" }));
  await refused(/not a directory/, deleted("out/file"));
  await refused(/not a directory/, entry("h", { type: "1", link: "out/file" }));
  await refused(/not another file/, entry("h", { type: "1", link: "out" }));
  await refused(/not another file/, entry("kept", { type: "1", link: "kept" }));
  await refused(/unsafe name/, entry("h", { type: "1", link: "../../outside/file" }));
  await refused(/kind a cache cannot hold/, entry("disk", { type: "3", major: 8 }));
  await refused(/kind a cache cannot hold/, entry("block", { type: "4" }));
  await refused(/replaces its own root/, entry(".", { data: "x" }));
  await refused(/without its own content/, directory("dir", { records: { "SCHILY.xattr.trusted.overlay.redirect": "/other" } }));
  await refused(/ends inside an entry/, entry("cut", { data: "x".repeat(2000) }).subarray(0, 600));
  await symlink(await archive(entry("x")), join(home, "link.tar"));
  await assert.rejects(cache.keep(join(home, "link.tar"), signal), { code: "ELOOP" });
  // A directory's time is set last. By then its parent may be a link to the host.
  await mkdir(join(outside, "inner"));
  const before = (await lstat(join(outside, "inner"))).mtimeMs;
  await cache.keep(await archive(directory("p"), directory("p/inner", { time: 1 }), deleted("p"), entry("p", { type: "2", link: outside })), signal);
  assert.equal((await lstat(join(outside, "inner"))).mtimeMs, before);
  // Replacing the link and writing the shared file leave the old version alone.
  await cache.keep(await archive(entry("out", { data: "a file now" }), entry("kept", { data: "new", mode: 0o6755 })), signal);
  assert.equal(await read(cache, "kept"), "kept");
  assert.equal(await readFile(join(outside, "file"), "utf8"), "host");
  const after = await open();
  assert.equal(await read(after, "kept"), "new");
  assert.equal((await lstat(join(after.directory, "kept"))).mode & 0o7777, 0o755);
  await assert.rejects(access(join(home, "escape")), { code: "ENOENT" });
  await cache.close();
  await after.close();
});

test("a failed or cancelled keep leaves the cache as it was, and a full disk is refused", async t => {
  const { machine, open, keep, archive, read } = await fixture(t);
  await keep(entry("a", { data: "a" }));
  const cache = await open();
  await assert.rejects(cache.keep(await archive(entry("b"), entry("../x")), signal), /unsafe name/);
  await assert.rejects(cache.keep(await archive(entry("b")), AbortSignal.abort(new Error("cancelled"))), /cancelled/);
  await assert.rejects(jobCaches(machine, { floorBytes: 2 ** 60 }).open("https://host/repo", "pnpm", "me", signal)
    .then(full => full.keep(join(machine, "nothing"), signal)), /no room for the cache/);
  assert.deepEqual(await readdir(join(machine, "checkouts")), []);
  assert.equal(await read(cache, "a"), "a");
  assert.equal((await versions(machine)).length, 1);
  await cache.close();
});

test("a cache whose current version is gone starts again from empty", async t => {
  const { machine, open, keep, read } = await fixture(t);
  await keep(entry("a", { data: "a" }));
  const [name] = await readdir(join(machine, "caches")), [id] = await versions(machine);
  // As a power loss or a deletion by hand can leave it: the pointer names what is not there, whole or in part.
  for (const gone of [join(id, "tree"), id]) {
    await rm(join(machine, "caches", name, "versions", gone), { recursive: true });
    const empty = await open();
    assert.deepEqual(await readdir(empty.directory), []);
    await empty.close();
  }
  await keep(entry("b", { data: "b" }));
  const after = await open();
  assert.equal(await read(after, "b"), "b");
  await after.close();
});

test("kept files and directories have the times their job left, so tools that compare times stay quiet", async t => {
  const { open, keep } = await fixture(t);
  await keep(directory("d", { time: 1000 }), entry("d/old", { data: "a", time: 2000 }),
    entry("d/exact", { data: "b", records: { mtime: "3000.5" } }), entry("d/link", { type: "2", link: "old", time: 4000 }));
  const times = async () => {
    const cache = await open();
    const found = await Promise.all(["d", "d/old", "d/exact", "d/link"].map(async name => (await lstat(join(cache.directory, name))).mtimeMs / 1000));
    await cache.close();
    return found;
  };
  assert.deepEqual(await times(), [1000, 2000, 3000.5, 4000]);
  // A version made from this one keeps them, for directories too.
  await keep(entry("other", { data: "c" }));
  assert.deepEqual(await times(), [1000, 2000, 3000.5, 4000]);
});

test("a cache that would outgrow its limit starts again from empty", async t => {
  const { machine, caches, archive } = await fixture(t);
  const limited = jobCaches(machine, { floorBytes: 0, maxBytes: 100_000 });
  const keep = async name => {
    const cache = await limited.open("p", "pnpm", "me", signal);
    const note = await cache.keep(await archive(entry(name, { data: "x".repeat(60_000) })), signal);
    const before = await readdir(cache.directory);
    await cache.close();
    return { note, before };
  };
  assert.equal((await keep("first")).note, undefined);
  const second = await keep("second");
  assert.match(second.note, /over its limit/);
  assert.deepEqual(second.before, ["first"], "the job's own version stays as it was");
  const after = await limited.open("p", "pnpm", "me", signal);
  assert.deepEqual(await readdir(after.directory), []);
  await after.close();
});

test("fabric clean removes a cache no job opened for a week, but not while one reads it", async t => {
  const { home, machine, open, keep } = await fixture(t);
  const before = process.env.FABRIC_MACHINE_DIR;
  process.env.FABRIC_MACHINE_DIR = machine;
  t.after(() => { process.env.FABRIC_MACHINE_DIR = before; });
  await mkdir(join(home, "fabric"), { mode: 0o700 });
  const clean = async () => (await cleanStores(join(home, "fabric"), false, new Set())).map(({ store, action }) => [store, action]);
  await keep(entry("a", { data: "a" }));
  const reader = await open();
  const [name] = await readdir(join(machine, "caches"));
  const week = new Date(Date.now() - 8 * 86_400_000);
  assert.deepEqual(await clean(), []);
  await utimes(join(machine, "caches", name), week, week);
  assert.deepEqual(await clean(), [["machine/caches", "skipped"]]);
  await reader.close();
  await utimes(join(machine, "caches", name), week, week);
  assert.deepEqual(await clean(), [["machine/caches", "removed"]]);
  const again = await open();
  assert.deepEqual(await readdir(again.directory), []);
  await again.close();
});
