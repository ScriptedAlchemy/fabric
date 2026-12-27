import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import fs, { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { tar } from "../../../test/root-tar.mjs";
import { tryRootBuildLock } from "../../guest/src/root-build-lock.ts";
import { createEntry, entryPath } from "../src/environment-store.ts";

// Substitute only the native VM. Use the real sparse image, archive, manifests,
// build locks, pin links, filesystem accounting and cleanup paths.
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith("/guest/src/root-image.ts") && specifier === "./native-job.ts") {
    return { url: new URL("../../guest/test/support/root-image-builder.mjs", import.meta.url).href, shortCircuit: true };
  }
  return next(specifier, context);
} });
const { cachedRootSource, prepareRoot, prepareContainerArchive, removeCachedImage } = await import("@fabric/guest/root-image");
const { manageCache, storageOverview, storageCommand } = await import("../src/storage.ts");
hooks.deregister();

// Test files that run beside this one keep images in the shared machine directory, and its size counts here.
process.env.FABRIC_MACHINE_DIR = join(process.env.FABRIC_HOME, "storage-test-machine");

const all = { budgetMiB: 0, days: 7 };

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "fabric-storage-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cacheDir = join(home, "image-archives");
  const bytes = tar([{ path: "test", data: "fixture" }]);
  const prepare = (id = "a", reference = id, data = bytes) => prepareContainerArchive("sha256:" + id.repeat(64),
    "linux/arm64", reference, file => writeFile(file, data), { cacheDir });
  const publish = async (...args) => {
    await using lease = await prepare(...args);
    return join(cacheDir, basename(dirname(lease.archive)).split(".")[0]);
  };
  return { home, cacheDir, bytes, prepare, publish };
}

async function allocated(...paths) {
  const files = await Promise.all(paths.map(path => lstat(path, { bigint: true })));
  return files.reduce((sum, file) => sum + Number(file.blocks) * 512, 0);
}

test("cache eviction respects pins, unexpected files, symlinks and dry runs", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-cache-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cacheDir = join(home, "image-archives");
  const bytes = tar([{ path: "project.txt", data: "user content" }]);
  const original = join(home, "mine.tar");
  await writeFile(original, bytes);
  const policy = { days: 0, budgetMiB: 0 };
  const prepare = () => prepareContainerArchive("sha256:" + "a".repeat(64), "linux/arm64", "test",
    file => writeFile(file, bytes), { cacheDir });
  {
    await using lease = await prepare();
    const result = await manageCache(home, policy, false);
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0].pinned, true);
    assert.deepEqual(result.actions, []);
    assert.deepEqual(await readFile(lease.archive), bytes);
  }
  const preview = await manageCache(home, policy, true);
  assert.equal(preview.actions[0].action, "would remove");
  assert.ok(preview.reclaimed > 0);
  const dir = join(cacheDir, preview.entries[0].key);
  assert.deepEqual(await readFile(join(dir, "root.tar")), bytes);
  const extra = join(dir, "user.txt");
  await writeFile(extra, "mine");
  assert.deepEqual((await manageCache(home, policy, false)).actions, []);
  assert.equal(await readFile(extra, "utf8"), "mine");
  await rm(extra);
  await symlink(dir, join(home, "roots"));
  assert.equal((await storageOverview(home)).images.length, 1);
  assert.deepEqual((await manageCache(home, { days: 7, budgetMiB: 512 }, false)).actions, []);
  const result = await manageCache(home, policy, false);
  assert.equal(result.reclaimed, preview.reclaimed);
  assert.equal(result.actions[0].action, "removed");
  assert.deepEqual(await readdir(cacheDir), [preview.entries[0].key + ".build.lock"]);
  assert.deepEqual(await readFile(original), bytes);
});

test("storage measures allocated disk blocks once and keeps persistent files out of the eviction budget", async t => {
  const { home, bytes } = await fixture(t);
  const cacheDir = join(home, "roots");
  const archive = join(home, "work.tar");
  await writeFile(archive, bytes);
  const environment = join(home, "environments");
  await mkdir(environment);
  const workspace = join(environment, "workspace");
  await writeFile(workspace, "user workspace");
  await link(workspace, join(environment, "also-workspace"));
  const snapshot = join(environment, "snapshot");
  await writeFile(snapshot, "snapshot");
  await truncate(snapshot, 128 * 1024 ** 2);
  const external = await mkdtemp(join(tmpdir(), "fabric-user-data-"));
  t.after(() => rm(external, { recursive: true, force: true }));
  await writeFile(join(external, "project"), Buffer.alloc(1024 ** 2));
  const pointer = join(environment, "project");
  await symlink(external, pointer);
  const expected = await allocated(environment, workspace, snapshot, pointer);
  {
    await using lease = await prepareRoot(archive, { cacheDir });
    const overview = await storageOverview(home);
    const row = overview.usage.find(row => row.name === "environments");
    assert.equal(row.bytes, expected);
    assert.equal(row.protectedBytes, expected);
    assert.equal(overview.protectedBytes, overview.total);
    assert.equal(overview.reclaimable, 0);
    assert.equal(overview.images.length, 1);
    assert.ok(overview.available > 0);
    assert.equal(overview.images[0].pinned, true);
    assert.equal(overview.cacheBytes, await allocated(overview.images[0].path, lease.image, join(overview.images[0].path, "root.json")));
    assert.ok(overview.cacheBytes < (await lstat(lease.image)).size);
  }
  const idle = await manageCache(home, { budgetMiB: 1, days: 7 }, true);
  assert.deepEqual(idle.actions, []);
  const cleaned = await manageCache(home, all, false);
  assert.equal(cleaned.reclaimed, idle.total);
  assert.equal((await storageOverview(home)).images.length, 0);
  assert.equal(await allocated(environment, workspace, snapshot, pointer), expected);
  assert.deepEqual(await readFile(archive), bytes);
  assert.equal(await readFile(workspace, "utf8"), "user workspace");
});

test("expiry and oldest-first budget apply independently, including the exact expiry boundary", async t => {
  const { home, publish } = await fixture(t);
  const day = 86_400_000;
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2030, 0, 1) });
  const payload = tar([{ path: "large", data: "x".repeat(700 * 1024) }]);
  const old = await publish("a", "old", payload);
  t.mock.timers.tick(6 * day);
  const next = await publish("b", "middle", payload);
  t.mock.timers.tick(day);
  const latest = await publish("c", "latest", payload);
  const expired = await manageCache(home, { days: 7, budgetMiB: 16 }, true);
  assert.deepEqual(expired.actions.map(a => [a.path, a.reason]), [[old, "expired"]]);
  const policy = { days: 7, budgetMiB: 1 };
  const preview = await manageCache(home, policy, true);
  assert.deepEqual(preview.actions.map(a => [a.path, a.reason]), [[old, "expired"], [next, "over budget"]]);
  {
    using removing = await tryRootBuildLock(old + ".build.lock");
    assert.ok(removing);
    const during = await manageCache(home, policy, true);
    assert.deepEqual(during.actions.map(a => a.path), [next], "a second cleaner must not evict the newest image");
  }
  const results = await Promise.all([manageCache(home, policy, false), manageCache(home, policy, false)]);
  assert.equal(results[0].reclaimed + results[1].reclaimed, preview.reclaimed);
  assert.deepEqual((await manageCache(home, policy, true)).entries.map(a => a.path), [latest]);
  const immediate = await manageCache(home, { days: 0, budgetMiB: 16 }, true);
  assert.deepEqual(immediate.actions.map(a => a.path), [latest]);
});

test("a cache hit acquiring a lease and a held build lock protect the image from previews and concurrent clean", async t => {
  const { home, publish, prepare, bytes } = await fixture(t);
  const path = await publish();
  const [stale] = (await manageCache(home, all, true)).entries;
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const original = fs.link;
  const hook = t.mock.method(fs, "link", async (source, target) => {
    if (source === join(path, "root.tar")) {
      entered.resolve();
      await resume.promise;
    }
    return original(source, target);
  });
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
  const acquiring = prepare();
  try {
    await Promise.race([entered.promise, acquiring.then(() => assert.fail("cache hit bypassed the lease"))]);
    for (const dryRun of [true, false]) {
      const result = await manageCache(home, all, dryRun);
      assert.equal(result.entries[0].busy, true);
      assert.equal(result.protectedBytes, result.total);
      assert.deepEqual(result.actions, []);
    }
    assert.equal(await removeCachedImage(home, stale), false);
  } finally {
    resume.resolve();
  }
  {
    await using lease = await acquiring;
    assert.equal(lease.cache, "hit");
    assert.deepEqual(await readFile(lease.archive), bytes);
    assert.equal(await removeCachedImage(home, stale), false);
  }
  {
    using lock = await tryRootBuildLock(path + ".build.lock");
    assert.ok(lock);
    assert.deepEqual((await manageCache(home, all, false)).actions, []);
  }
  assert.equal((await manageCache(home, all, false)).reclaimed, stale.bytes);
});

test("replacement, unexpected files, shared files and misleading cache names survive cleanup and version sweeps", async t => {
  const { home, cacheDir, publish, bytes } = await fixture(t);
  const dir = await publish("a", "app");
  const metadata = join(dir, "archive.json"), file = join(dir, "root.tar");
  const [stale] = (await manageCache(home, all, true)).entries;
  const original = await readFile(metadata);
  await rename(metadata, join(home, "old-metadata"));
  await writeFile(metadata, original);
  assert.equal(await removeCachedImage(home, stale), false, "a new manifest must be re-inventoried");
  const shared = join(home, "persistent.tar");
  await link(file, shared);
  const protectedResult = await manageCache(home, all, false);
  assert.deepEqual(protectedResult.actions, []);
  assert.equal(protectedResult.protectedBytes, protectedResult.total);
  const partial = join(cacheDir, "mine.99999999.partial");
  const fake = join(cacheDir, "b".repeat(64) + ".99999999." + "a".repeat(36) + ".pin");
  for (const path of [partial, fake]) {
    await mkdir(path);
    await writeFile(join(path, "notes"), "mine");
  }
  const second = await publish("b", "app");
  assert.deepEqual(await readFile(file), bytes);
  await writeFile(join(second, "notes"), "mine");
  const third = await publish("c", "app");
  for (const path of [partial, fake, second]) assert.equal(await readFile(join(path, "notes"), "utf8"), "mine");
  await rm(shared);
  await rename(file, shared);
  await writeFile(file, bytes);
  await link(join(third, "archive.json"), join(home, "my-manifest"));
  assert.deepEqual((await manageCache(home, all, false)).actions, []);
  assert.deepEqual(await readFile(file), bytes);
  assert.deepEqual(await readFile(shared), bytes);
});

test("an equal-sized replacement root, invalid manifest or linked cache lock never authorizes deletion", async t => {
  const { home, bytes, publish } = await fixture(t);
  const source = join(home, "archive.tar");
  await writeFile(source, bytes);
  const built = await prepareRoot(source, { cacheDir: join(home, "roots") });
  await built[Symbol.asyncDispose]();
  const [root] = (await manageCache(home, all, true)).entries;
  const image = join(root.path, "root.img");
  const manifestFile = join(root.path, "root.json");
  const original = await readFile(manifestFile);
  const incomplete = JSON.parse(original);
  incomplete.image = { bytes: incomplete.image.bytes };
  await writeFile(manifestFile, JSON.stringify(incomplete));
  assert.equal(await cachedRootSource(source, join(home, "roots")), undefined);
  assert.deepEqual((await manageCache(home, all, false)).actions, []);
  await writeFile(manifestFile, original);
  const size = (await lstat(image)).size;
  await rename(image, join(home, "actual.img"));
  await writeFile(image, "user disk");
  await truncate(image, size);
  assert.equal(await removeCachedImage(home, root), false);
  const malformed = await publish();
  await writeFile(join(malformed, "archive.json"), "{");
  const linked = await publish("b");
  const lock = linked + ".build.lock";
  await rename(lock, join(home, "lock"));
  await symlink(join(home, "lock"), lock);
  assert.deepEqual((await manageCache(home, all, false)).actions, []);
  assert.equal((await lstat(image)).size, size);
  assert.deepEqual(await readFile(join(linked, "root.tar")), bytes);
  assert.equal(await readFile(join(malformed, "archive.json"), "utf8"), "{");
});

test("storage and clean show real paths, policy, protection and matching commands without creating missing homes", async t => {
  const { home, publish } = await fixture(t);
  const absent = join(home, "absent");
  assert.equal((await storageOverview(absent)).total, 0);
  assert.deepEqual((await manageCache(absent, all, false)).entries, []);
  await assert.rejects(lstat(absent), { code: "ENOENT" });
  const dir = await publish();
  t.mock.property(process, "env", { ...process.env, FABRIC_HOME: home, FABRIC_CACHE_MIB: "0", FABRIC_CACHE_DAYS: "3" });
  const log = t.mock.method(console, "log", () => {});
  const run = async (command, ...args) => {
    log.mock.resetCalls();
    assert.equal(await storageCommand(command, args), 0);
    return log.mock.calls.map(call => call.arguments.join(" ")).join("\n");
  };
  const overview = JSON.parse(await run("storage", "--json"));
  const preview = JSON.parse(await run("clean", "--dry-run", "--json"));
  assert.equal(overview.reclaimable, preview.reclaimed);
  assert.equal(overview.reclaimable, preview.actions[0].bytes);
  assert.equal(overview.total, overview.protectedBytes + overview.reclaimable);
  assert.equal(preview.actions[0].action, "would remove");
  const text = await run("storage");
  assert.ok(text.includes(home));
  assert.match(text, /KiB on disk.*available/);
  assert.match(text, /reclaimable.*protected/);
  assert.match(text, /fabric clean --dry-run/);
  const dry = await run("clean", "--budget-mib", "3", "--older-than-days", "0", "--dry-run");
  assert.ok(dry.includes(dir));
  assert.match(dry, /would remove.*expired/);
  assert.match(dry, /fabric clean --budget-mib 3 --older-than-days 0/);
  await assert.rejects(storageCommand("clean", ["--older-than-days", "1.5"]), /nonnegative whole number/);
  await assert.rejects(storageCommand("storage", ["--budget-mib", "0"]), /fabric storage/);
  const actual = JSON.parse(await run("clean", "--json"));
  assert.equal(actual.reclaimed, preview.reclaimed);
  assert.equal(actual.actions[0].action, "removed");
});

test("cleanup during an export and disposal after an interruption preserve foreign files", async t => {
  const { home, cacheDir, bytes, prepare } = await fixture(t);
  const source = join(home, "user.tar");
  await writeFile(source, bytes);
  const mode = (await lstat(source)).mode;
  await assert.rejects(prepareContainerArchive("sha256:" + "a".repeat(64), "linux/arm64", "app",
    path => link(source, path), { cacheDir }), /private regular file/);
  assert.equal((await lstat(source)).mode, mode, "a shared export must not chmod a user file");
  let directory;
  const interrupted = new Error("interrupted export");
  await assert.rejects(prepareContainerArchive("sha256:" + "a".repeat(64), "linux/arm64", "app", async file => {
    directory = dirname(file);
    await writeFile(file, bytes);
    await writeFile(join(directory, "notes"), "foreign");
    const overview = await storageOverview(home);
    assert.equal(overview.protectedBytes, overview.total);
    assert.equal(overview.reclaimable, 0);
    assert.deepEqual((await manageCache(home, all, false)).actions, []);
    assert.deepEqual(await readFile(file), bytes);
    throw interrupted;
  }, { cacheDir }), error => error === interrupted);
  const lease = await prepare();
  const note = join(dirname(lease.archive), "notes");
  await writeFile(note, "separate user file");
  await lease[Symbol.asyncDispose]();
  assert.equal((await manageCache(home, all, false)).actions[0].action, "removed");
  assert.equal(await readFile(note, "utf8"), "separate user file");
  assert.equal(await readFile(join(directory, "notes"), "utf8"), "foreign");
});

test("unreadable manifests and subtrees leave other images reclaimable", async t => {
  const { home, publish } = await fixture(t);
  const good = await realpath(await publish("a"));
  const bad = await realpath(await publish("b"));
  const metadata = join(bad, "archive.json");
  const blocked = join(await realpath(home), "protected-subtree");
  await mkdir(blocked);
  await writeFile(join(blocked, "secret"), "keep me");
  // Exercise the same failure when CI runs as root.
  for (const [method, denied] of [["open", metadata], ["readdir", blocked]]) {
    const original = fs[method];
    const hook = t.mock.method(fs, method, async (path, ...args) => {
      if (path === denied) throw Object.assign(new Error("permission denied"), { code: "EACCES", path });
      return original(path, ...args);
    });
    t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
  }
  syncBuiltinESMExports();
  const overview = await storageOverview(home);
  assert.equal(overview.incomplete, true);
  assert.deepEqual(overview.unreadablePaths, [metadata, blocked].sort());
  assert.ok(overview.usage.some(row => row.name === "protected-subtree" && row.incomplete));
  const cleaned = await manageCache(home, all, false);
  assert.deepEqual(cleaned.unreadablePaths, [metadata]);
  assert.deepEqual(cleaned.actions.map(row => [row.path, row.action]), [[good, "removed"]]);
  assert.deepEqual((await readdir(bad)).sort(), ["archive.json", "root.tar"]);
  assert.equal(await readFile(join(blocked, "secret"), "utf8"), "keep me");
});

test("an alias FABRIC_HOME is resolved once and flags override invalid environment values independently", async t => {
  const { home: real, publish } = await fixture(t);
  const alias = real + "-alias";
  await symlink(real, alias);
  t.after(() => rm(alias, { force: true }));
  await publish("a");
  t.mock.property(process, "env", { ...process.env, FABRIC_HOME: alias });
  const log = t.mock.method(console, "log", () => {});
  const run = async (command, ...args) => {
    log.mock.resetCalls();
    assert.equal(await storageCommand(command, args), 0);
    return JSON.parse(log.mock.calls.at(-1).arguments[0]);
  };
  const overview = await run("storage", "--json");
  assert.equal(overview.home, await realpath(real));
  assert.equal(overview.images.length, 1);
  process.env.FABRIC_CACHE_MIB = "bad";
  process.env.FABRIC_CACHE_DAYS = "also-bad";
  const clean = await run("clean", "--budget-mib", "0", "--older-than-days", "0", "--dry-run", "--json");
  assert.equal(clean.home, await realpath(real));
  assert.equal(clean.policy.budgetMiB, 0);
  assert.equal(clean.policy.days, 0);
  assert.equal(clean.actions[0].action, "would remove");
  await assert.rejects(storageCommand("storage", []), /FABRIC_CACHE_MIB/);
  await assert.rejects(storageCommand("clean", ["--budget-mib", "0"]), /FABRIC_CACHE_DAYS/);
  delete process.env.FABRIC_CACHE_MIB;
  delete process.env.FABRIC_CACHE_DAYS;
  await assert.rejects(storageCommand("clean", ["--budget-mib", "nope"]), /--budget-mib/);
  await assert.rejects(storageCommand("clean", ["--older-than-days", "nope"]), /--older-than-days/);
});

test("storage labels function-specific disks and attributes shared inodes to verified images first", async t => {
  const { home, publish } = await fixture(t);
  const workDisks = join(home, "work-disks");
  await mkdir(workDisks);
  await writeFile(join(workDisks, "guest-root"), Buffer.alloc(64 * 1024));
  const environment = join(home, "environments");
  await mkdir(environment);
  const local = join(environment, "workspace");
  await writeFile(local, "keep");
  await link(join(await publish(), "root.tar"), join(environment, "linked-archive"));
  const overview = await storageOverview(home);
  const work = overview.usage.find(row => row.name === "work-disks");
  assert.equal(work.owner, "guest work disks");
  const env = overview.usage.find(row => row.name === "environments");
  assert.equal(env.owner, "environments and snapshots");
  assert.equal(env.bytes, await allocated(environment, local), "the linked image inode is attributed to image-archives first");
  const archiveRow = overview.usage.find(row => row.name === "image-archives");
  assert.ok(archiveRow.bytes >= overview.cacheBytes);
  assert.equal(overview.images.length, 1);
  assert.equal(overview.cacheBytes, overview.images[0].bytes);
  assert.equal(overview.total, overview.usage.reduce((sum, row) => sum + row.bytes, 0));
});

test("explicit clean includes dead Span scratch actions and text reasons without manageCache side effects", async t => {
  const { home } = await fixture(t);
  const staging = join(home, "staging", "span");
  const publicationId = "00000000-0000-4000-8000-000000000000";
  const scratch = join(staging, `span-run-${publicationId}`);
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const scratchInfo = await lstat(scratch, { bigint: true });
  await writeFile(join(scratch, "owner"), JSON.stringify({
    identity: `${scratchInfo.dev}:${scratchInfo.ino}:${scratchInfo.birthtimeNs}`, publicationId, pid: 2_147_483_647,
  }), { mode: 0o600 });
  t.mock.property(process, "env", { ...process.env, FABRIC_HOME: home });
  await manageCache(home, all, false);
  const log = t.mock.method(console, "log", () => {});
  assert.equal(await storageCommand("clean", ["--dry-run", "--json"]), 0);
  const result = JSON.parse(log.mock.calls.at(-1).arguments[0]);
  assert.deepEqual(result.scratch, [{ path: await realpath(scratch), action: "would remove" }]);
  assert.ok(await lstat(scratch));
  log.mock.resetCalls();
  assert.equal(await storageCommand("clean", ["--dry-run"]), 0);
  const text = log.mock.calls.map(call => call.arguments.join(" ")).join("\n");
  assert.match(text, /would remove.*span-run-/);
  assert.match(text, /span scratch/);
});

async function walkBlocks(root, deduplicate) {
  const seen = new Set();
  async function walk(path) {
    const info = await lstat(path, { bigint: true });
    const key = `${info.dev}:${info.ino}`;
    if (deduplicate && seen.has(key)) return 0;
    seen.add(key);
    let bytes = Number(info.blocks) * 512;
    if (info.isDirectory()) {
      for (const name of await readdir(path)) bytes += await walk(join(path, name));
    }
    return bytes;
  }
  return walk(root);
}

test("storage lists named environment rows once, including hard links and protected non-record entries", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "fabric-env-rows-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const registry = join(home, "environments");
  await mkdir(registry, { mode: 0o700 });
  const alpha = entryPath(registry, "alpha");
  const golden = entryPath(registry, "golden", "snapshot");
  await createEntry(alpha, "environment", {}, t.signal);
  await createEntry(golden, "snapshot", {}, t.signal);
  const alphaData = join(alpha, "workspace", "alpha.bin");
  const shared = join(alpha, "workspace", "shared.bin");
  const goldenData = join(golden, "workspace", "golden.bin");
  await writeFile(alphaData, Buffer.alloc(64 * 1024));
  await writeFile(shared, Buffer.alloc(128 * 1024));
  await writeFile(goldenData, Buffer.alloc(32 * 1024));
  await mkdir(join(alpha, "workspace", "nested"));
  await writeFile(join(alpha, "workspace", "nested", "snapshot-golden"), Buffer.alloc(8 * 1024));
  await link(shared, join(golden, "workspace", "shared-link.bin"));

  const staging = join(registry, ".creating-00000000-0000-4000-8000-000000000000");
  await mkdir(staging, { mode: 0o700 });
  await writeFile(join(staging, "partial.bin"), Buffer.alloc(32 * 1024));
  await symlink(alpha, join(registry, "environment-linked"));
  const linkedManifest = join(registry, "environment-linked-manifest");
  await mkdir(linkedManifest, { mode: 0o700 });
  await symlink(join(alpha, "environment.json"), join(linkedManifest, "environment.json"));
  await writeFile(join(registry, "unknown.txt"), Buffer.alloc(16 * 1024));
  await mkdir(join(registry, "foreign-dir"));
  await writeFile(join(registry, "foreign-dir", "data.bin"), Buffer.alloc(16 * 1024));
  const broken = entryPath(registry, "broken");
  await mkdir(broken, { mode: 0o700 });
  await writeFile(join(broken, "environment.json"), "{", { mode: 0o600 });

  const homeBefore = await readdir(home);
  const first = await storageOverview(home);
  const second = await storageOverview(home);
  assert.deepEqual(second.environments, first.environments);
  assert.equal(second.total, first.total);
  assert.deepEqual(await readdir(home), homeBefore, "read-only inventory creates no home entries");

  assert.deepEqual(first.environments.map(row => [row.kind, row.name]), [
    ["environment", "alpha"], ["snapshot", "golden"],
  ]);
  const rows = new Map(first.environments.map(row => [`${row.kind}:${row.name}`, row]));
  assert.ok(rows.get("environment:alpha").bytes > 0);
  assert.ok(rows.get("snapshot:golden").bytes > 0);
  assert.equal(rows.get("environment:alpha").incomplete, false);
  assert.equal(rows.get("snapshot:golden").incomplete, false);

  const unique = await walkBlocks(registry, true);
  const apparent = await walkBlocks(registry, false);
  const sharedBlocks = Number((await lstat(shared, { bigint: true })).blocks) * 512;
  const environmentRow = first.usage.find(row => row.name === "environments");
  assert.equal(environmentRow.bytes, unique);
  assert.equal(apparent - unique, sharedBlocks, "the paired hard link is counted once");
  const alphaStandalone = await walkBlocks(alpha, true);
  const goldenStandalone = await walkBlocks(golden, true);
  assert.equal(
    rows.get("environment:alpha").bytes + rows.get("snapshot:golden").bytes,
    alphaStandalone + goldenStandalone - sharedBlocks,
    "the hard-linked inode is attributed to exactly one named row",
  );
  assert.equal(first.total, first.usage.reduce((sum, row) => sum + row.bytes, 0));
  assert.ok(first.environments.every(row => row.bytes <= environmentRow.bytes));

  t.mock.property(process, "env", { ...process.env, FABRIC_HOME: home });
  const log = t.mock.method(console, "log", () => {});
  assert.equal(await storageCommand("storage", []), 0);
  const text = log.mock.calls.map(call => call.arguments.join(" ")).join("\n");
  assert.match(text, /Named environments and snapshots/);
  assert.match(text, /environment\s+alpha/);
  assert.match(text, /snapshot\s+golden/);
  assert.match(text, /Stop keeps \/workspace/);
  assert.match(text, /fabric env stop NAME/);
  assert.match(text, /fabric env remove NAME/);
  assert.match(text, /Snapshots remain until/);
  assert.match(text, /fabric env remove-snapshot NAME/);
  assert.match(text, /fabric env list/);
});

test("storage does not follow a top-level environments symlink to foreign contents", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "fabric-env-link-home-")));
  const foreign = await realpath(await mkdtemp(join(tmpdir(), "fabric-env-link-target-")));
  t.after(() => Promise.all([rm(home, { recursive: true, force: true }), rm(foreign, { recursive: true, force: true })]));
  await writeFile(join(foreign, "large.bin"), Buffer.alloc(1024 * 1024));
  await symlink(foreign, join(home, "environments"));

  const first = await storageOverview(home);
  const second = await storageOverview(home);
  assert.deepEqual(first.environments, []);
  assert.equal(first.total, second.total);
  assert.ok(first.total < 1024 * 1024, "foreign target bytes are not traversed");
  const linkInfo = await lstat(join(home, "environments"), { bigint: true });
  const row = first.usage.find(item => item.name === "environments");
  if (Number(linkInfo.blocks) > 0) assert.equal(row?.bytes, Number(linkInfo.blocks) * 512);
});

test("storage marks environment rows incomplete and retains unreadable paths", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "fabric-env-unreadable-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const registry = join(home, "environments");
  await mkdir(registry, { mode: 0o700 });
  const env = entryPath(registry, "alpha");
  await createEntry(env, "environment", {}, t.signal);
  const blocked = join(env, "workspace", "secret");
  await mkdir(blocked);
  await writeFile(join(blocked, "keep"), "secret");

  const originalReadDir = fs.readdir;
  const hook = t.mock.method(fs, "readdir", async (path, ...args) => {
    if (path === blocked) throw Object.assign(new Error("permission denied"), { code: "EACCES", path: blocked });
    return originalReadDir(path, ...args);
  });
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();

  const overview = await storageOverview(home);
  assert.equal(overview.incomplete, true);
  assert.ok(overview.unreadablePaths.includes(blocked));
  const row = overview.environments.find(item => item.name === "alpha");
  assert.equal(row?.incomplete, true);
  assert.equal(overview.usage.find(item => item.name === "environments")?.incomplete, true);

  t.mock.property(process, "env", { ...process.env, FABRIC_HOME: home });
  const log = t.mock.method(console, "log", () => {});
  assert.equal(await storageCommand("storage", []), 0);
  const text = log.mock.calls.map(call => call.arguments.join(" ")).join("\n");
  assert.match(text, /restore its provider/);
  assert.match(text, /retry fabric env stop NAME/);
});

test("storage keeps the previous environment list guidance without recognized rows", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "fabric-env-unknown-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const registry = join(home, "environments");
  await mkdir(registry, { mode: 0o700 });
  await writeFile(join(registry, "unknown.txt"), "untracked");
  await mkdir(join(registry, ".creating-00000000-0000-4000-8000-000000000000"));

  const overview = await storageOverview(home);
  assert.deepEqual(overview.environments, []);
  assert.ok(overview.usage.some(row => row.name === "environments"));

  t.mock.property(process, "env", { ...process.env, FABRIC_HOME: home });
  const log = t.mock.method(console, "log", () => {});
  assert.equal(await storageCommand("storage", []), 0);
  const text = log.mock.calls.map(call => call.arguments.join(" ")).join("\n");
  assert.match(text, /Review environments and snapshots with fabric env list/);
});

test("storage lists unreadable environment manifests as incomplete named rows", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "fabric-env-manifest-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const registry = join(home, "environments");
  await mkdir(registry, { mode: 0o700 });
  const alpha = entryPath(registry, "alpha");
  const beta = entryPath(registry, "beta");
  const golden = entryPath(registry, "golden", "snapshot");
  await createEntry(alpha, "environment", {}, t.signal);
  await createEntry(beta, "environment", {}, t.signal);
  await createEntry(golden, "snapshot", {}, t.signal);
  await writeFile(join(alpha, "workspace", "alpha.bin"), Buffer.alloc(64 * 1024));
  await writeFile(join(beta, "workspace", "beta.bin"), Buffer.alloc(32 * 1024));
  await writeFile(join(golden, "workspace", "golden.bin"), Buffer.alloc(16 * 1024));
  const deniedAlpha = join(alpha, "environment.json");
  const deniedBeta = join(beta, "environment.json");
  const deniedGolden = join(golden, "environment.json");
  const originalReadFile = fs.readFile;
  const originalLstat = fs.lstat;
  const readHook = t.mock.method(fs, "readFile", async (path, ...args) => {
    if (path === deniedAlpha) throw Object.assign(new Error("permission denied"), { code: "EACCES", path });
    if (path === deniedGolden) throw Object.assign(new Error("operation not permitted"), { code: "EPERM", path });
    return originalReadFile(path, ...args);
  });
  const statHook = t.mock.method(fs, "lstat", async (path, ...args) => {
    if (path === deniedBeta) throw Object.assign(new Error("operation not permitted"), { code: "EPERM", path });
    return originalLstat(path, ...args);
  });
  t.after(() => {
    readHook.mock.restore();
    statHook.mock.restore();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();

  const overview = await storageOverview(home);
  assert.equal(overview.incomplete, true);
  assert.deepEqual(overview.unreadablePaths, [deniedAlpha, deniedBeta, deniedGolden].sort());
  assert.deepEqual(overview.environments.map(row => [row.kind, row.name, row.incomplete]), [
    ["environment", "alpha", true],
    ["environment", "beta", true],
    ["snapshot", "golden", true],
  ]);
  const rows = new Map(overview.environments.map(row => [`${row.kind}:${row.name}`, row]));
  assert.equal(rows.get("environment:alpha").bytes, await walkBlocks(alpha, true));
  assert.ok(rows.get("environment:beta").bytes > 0);
  assert.equal(rows.get("snapshot:golden").bytes, await walkBlocks(golden, true));
  assert.equal(overview.usage.find(row => row.name === "environments")?.incomplete, true);
});

test("storage propagates unexpected environment manifest read errors", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "fabric-env-eio-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const registry = join(home, "environments");
  await mkdir(registry, { mode: 0o700 });
  const env = entryPath(registry, "alpha");
  await createEntry(env, "environment", {}, t.signal);
  await writeFile(join(env, "workspace", "data.bin"), Buffer.alloc(8 * 1024));
  const manifest = join(env, "environment.json");
  const originalReadFile = fs.readFile;
  const hook = t.mock.method(fs, "readFile", async (path, ...args) => {
    if (path === manifest) throw Object.assign(new Error("input/output error"), { code: "EIO", path });
    return originalReadFile(path, ...args);
  });
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  await assert.rejects(storageOverview(home), error => error?.code === "EIO");
});

test("storage gives snapshot guidance without interrupted environment stop instructions", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "fabric-env-snapshot-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const registry = join(home, "environments");
  await mkdir(registry, { mode: 0o700 });
  const golden = entryPath(registry, "golden", "snapshot");
  await createEntry(golden, "snapshot", {}, t.signal);
  await writeFile(join(golden, "workspace", "golden.bin"), Buffer.alloc(32 * 1024));
  t.mock.property(process, "env", { ...process.env, FABRIC_HOME: home });
  const log = t.mock.method(console, "log", () => {});
  const run = async () => {
    log.mock.resetCalls();
    assert.equal(await storageCommand("storage", []), 0);
    return log.mock.calls.map(call => call.arguments.join(" ")).join("\n");
  };
  const complete = await run();
  assert.match(complete, /snapshot\s+golden/);
  assert.match(complete, /Snapshots remain until/);
  assert.match(complete, /fabric env remove-snapshot NAME/);
  assert.match(complete, /Review state with fabric env list/);
  assert.doesNotMatch(complete, /fabric env stop|Stop keeps|restore its provider|interrupted/i);

  const blocked = join(golden, "workspace", "secret");
  await mkdir(blocked);
  await writeFile(join(blocked, "keep"), "secret");
  const originalReadDir = fs.readdir;
  const hook = t.mock.method(fs, "readdir", async (path, ...args) => {
    if (path === blocked) throw Object.assign(new Error("permission denied"), { code: "EACCES", path: blocked });
    return originalReadDir(path, ...args);
  });
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const overview = await storageOverview(home);
  assert.equal(overview.environments.find(row => row.name === "golden")?.incomplete, true);
  const incomplete = await run();
  assert.match(incomplete, /snapshot\s+golden · incomplete/);
  assert.match(incomplete, /Review incomplete snapshots with fabric env list/);
  assert.match(incomplete, /fabric env remove-snapshot NAME/);
  assert.doesNotMatch(incomplete, /fabric env stop|Stop keeps|restore its provider|interrupted/i);
});

test("unattributed unreadable environment paths do not suggest interrupted environment stops", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "fabric-env-unattributed-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const registry = join(home, "environments");
  await mkdir(registry, { mode: 0o700 });
  const env = entryPath(registry, "alpha");
  await createEntry(env, "environment", {}, t.signal);
  await writeFile(join(env, "workspace", "data.bin"), Buffer.alloc(8 * 1024));
  const blocked = join(registry, "unknown-subtree");
  await mkdir(blocked);
  await writeFile(join(blocked, "keep"), "secret");
  const originalReadDir = fs.readdir;
  const hook = t.mock.method(fs, "readdir", async (path, ...args) => {
    if (path === blocked) throw Object.assign(new Error("permission denied"), { code: "EACCES", path: blocked });
    return originalReadDir(path, ...args);
  });
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();

  const overview = await storageOverview(home);
  assert.equal(overview.incomplete, true);
  assert.ok(overview.unreadablePaths.includes(blocked));
  assert.equal(overview.environments.find(row => row.name === "alpha")?.incomplete, false);
  assert.equal(overview.usage.find(row => row.name === "environments")?.incomplete, true);
  t.mock.property(process, "env", { ...process.env, FABRIC_HOME: home });
  const log = t.mock.method(console, "log", () => {});
  assert.equal(await storageCommand("storage", []), 0);
  const text = log.mock.calls.map(call => call.arguments.join(" ")).join("\n");
  assert.match(text, /fabric env list/);
  assert.doesNotMatch(text, /restore its provider|retry fabric env stop|interrupted/i);
});

test("storage --json exposes named environment rows", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "fabric-env-json-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const registry = join(home, "environments");
  await mkdir(registry, { mode: 0o700 });
  const env = entryPath(registry, "alpha");
  const golden = entryPath(registry, "golden", "snapshot");
  await createEntry(env, "environment", {}, t.signal);
  await createEntry(golden, "snapshot", {}, t.signal);
  await writeFile(join(env, "workspace", "alpha.bin"), Buffer.alloc(16 * 1024));
  await writeFile(join(golden, "workspace", "golden.bin"), Buffer.alloc(8 * 1024));
  t.mock.property(process, "env", { ...process.env, FABRIC_HOME: home });
  const log = t.mock.method(console, "log", () => {});
  assert.equal(await storageCommand("storage", ["--json"]), 0);
  const overview = JSON.parse(log.mock.calls.at(-1).arguments[0]);
  assert.deepEqual(overview.environments.map(row => [row.kind, row.name, row.incomplete]), [
    ["environment", "alpha", false],
    ["snapshot", "golden", false],
  ]);
  for (const row of overview.environments) {
    assert.equal(typeof row.bytes, "number");
    assert.ok(row.bytes > 0);
  }
  assert.ok(overview.usage.some(row => row.name === "environments"));
});

test("storage attributes nested entries named like environments to their parent row", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "fabric-env-nested-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const registry = join(home, "environments");
  await mkdir(registry, { mode: 0o700 });
  const alpha = entryPath(registry, "alpha");
  const beta = entryPath(registry, "beta");
  await createEntry(alpha, "environment", {}, t.signal);
  await createEntry(beta, "environment", {}, t.signal);
  await writeFile(join(alpha, "workspace", "alpha.bin"), Buffer.alloc(64 * 1024));
  await writeFile(join(beta, "workspace", "beta.bin"), Buffer.alloc(32 * 1024));
  const nestedBeta = join(alpha, "workspace", "environment-beta");
  await createEntry(nestedBeta, "environment", {}, t.signal);
  await writeFile(join(nestedBeta, "workspace", "nested.bin"), Buffer.alloc(4 * 1024));
  const nestedAlpha = join(beta, "workspace", "environment-alpha");
  await createEntry(nestedAlpha, "environment", {}, t.signal);
  await writeFile(join(nestedAlpha, "workspace", "nested.bin"), Buffer.alloc(4 * 1024));

  const overview = await storageOverview(home);
  assert.deepEqual(overview.environments.map(row => [row.kind, row.name]), [
    ["environment", "alpha"], ["environment", "beta"],
  ]);
  const rows = new Map(overview.environments.map(row => [`${row.kind}:${row.name}`, row]));
  assert.equal(rows.get("environment:alpha").bytes, await walkBlocks(alpha, true));
  assert.equal(rows.get("environment:beta").bytes, await walkBlocks(beta, true));
  assert.equal(overview.usage.find(row => row.name === "environments")?.bytes, await walkBlocks(registry, true));
});
