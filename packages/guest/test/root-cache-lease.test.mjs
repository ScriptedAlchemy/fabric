import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fsPromises, { mkdir, mkdtemp, open, readdir, rm, stat, writeFile } from "node:fs/promises";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { tar } from "../../../test/root-tar.mjs";

const rootModule = new URL("../src/root-image.ts", import.meta.url);
const hooks = registerHooks({ resolve(specifier, context, next) {
  return context.parentURL === rootModule.href && specifier === "./native-job.ts"
    ? { url: new URL("./support/root-image-builder.mjs", import.meta.url).href, shortCircuit: true }
    : next(specifier, context);
} });
const { prepareRoot, prepareContainerRoot, cachedRootSource } = await import(rootModule.href);
hooks.deregister();

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-root-lease-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const archive = join(directory, "root.tar"), cacheDir = join(directory, "roots");
  await writeFile(archive, tar([{ path: "version", data: "one" }]));
  return { directory, archive, cacheDir,
    replace: () => writeFile(archive, tar([{ path: "version", data: "two".repeat(1000) }])) };
}

async function stamp(image) {
  await using file = await open(image);
  const bytes = Buffer.alloc(32);
  assert.equal((await file.read(bytes, 0, bytes.length, 0)).bytesRead, bytes.length);
  return bytes.toString("hex");
}

async function pins(cacheDir) { return (await readdir(cacheDir)).filter(name => name.endsWith(".pin")); }

function intercept(t, name, callback) {
  const original = fsPromises[name];
  const mocked = t.mock.method(fsPromises, name, (...args) => callback(original, ...args));
  syncBuiltinESMExports();
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
}

test("prepared and fleet roots keep independent links through replacement until each consumer releases", async t => {
  const { archive, cacheDir, replace } = await fixture(t);
  await using first = await prepareRoot(archive, { cacheDir });
  await using second = await prepareRoot(archive, { cacheDir });
  await using cached = await cachedRootSource(archive, cacheDir);
  assert.ok(cached);
  assert.equal(first.cache, "miss");
  assert.equal(second.cache, "hit");
  assert.notEqual(first.image, second.image);
  assert.equal((await stat(first.image)).ino, (await stat(second.image)).ino);
  assert.equal((await stat(first.image)).ino, (await stat(cached.image)).ino);
  assert.equal(cached.root.sha256, first.sha256);
  await replace();
  await using replacement = await prepareRoot(archive, { cacheDir });
  assert.notEqual(replacement.sha256, first.sha256);
  assert.equal(await stamp(first.image), first.sha256);
  assert.equal(await stamp(cached.image), first.sha256);
  assert.equal(await stamp(replacement.image), replacement.sha256);
  assert.equal((await readdir(cacheDir)).filter(name => /^[a-f0-9]{64}$/.test(name)).length, 2);
  await first[Symbol.asyncDispose]();
  await first[Symbol.asyncDispose]();
  await assert.rejects(stat(first.image), { code: "ENOENT" });
  assert.equal(await stamp(second.image), first.sha256);
  await second[Symbol.asyncDispose]();
  await cached[Symbol.asyncDispose]();
  await replacement[Symbol.asyncDispose]();
  assert.deepEqual(await pins(cacheDir), []);
});

test("root preparation retries when a cache sweep wins the atomic link", async t => {
  const { archive, cacheDir } = await fixture(t);
  const built = await prepareRoot(archive, { cacheDir });
  await built[Symbol.asyncDispose]();
  let swept = false;
  intercept(t, "link", async (link, source, target) => {
    if (!swept && basename(source) === "root.img" && /^[a-f0-9]{64}$/.test(basename(dirname(source)))) {
      swept = true;
      await rm(dirname(source), { recursive: true, force: true });
    }
    return link(source, target);
  });
  await using root = await prepareRoot(archive, { cacheDir });
  assert.equal(swept, true);
  assert.equal(root.cache, "miss");
  assert.equal(await stamp(root.image), root.sha256);
  assert.equal((await pins(cacheDir)).length, 1, "the failed acquisition left no empty pin directory");
});

test("a swept cached fleet image is a miss with no abandoned pin", async t => {
  const { archive, cacheDir } = await fixture(t);
  const root = await prepareRoot(archive, { cacheDir });
  await root[Symbol.asyncDispose]();
  intercept(t, "link", async (link, source, target) => {
    if (basename(source) === "root.img") await rm(dirname(source), { recursive: true, force: true });
    return link(source, target);
  });
  assert.equal(await cachedRootSource(archive, cacheDir), undefined);
  assert.deepEqual((await readdir(cacheDir)).filter(name => !name.endsWith(".build.lock")), []);
});

test("cancellation after cache acquisition releases the unreturned pin", async t => {
  const { archive, cacheDir } = await fixture(t);
  const root = await prepareRoot(archive, { cacheDir });
  await root[Symbol.asyncDispose]();
  const stop = new AbortController(), reason = new Error("cancel acquired root");
  intercept(t, "link", async (link, source, target) => {
    await link(source, target);
    if (basename(source) === "root.img") stop.abort(reason);
  });
  await assert.rejects(prepareRoot(archive, { cacheDir, signal: stop.signal }), error => error === reason);
  assert.deepEqual(await pins(cacheDir), []);
});

test("a publication failure releases the image pinned before publication", async t => {
  const { archive, cacheDir } = await fixture(t);
  const reason = new Error("publication failed");
  intercept(t, "rename", async (rename, source, target) => {
    if (String(source).endsWith(".partial")) {
      assert.equal((await pins(cacheDir)).length, 1, "the image is pinned before it becomes sweepable");
      throw reason;
    }
    return rename(source, target);
  });
  await assert.rejects(prepareRoot(archive, { cacheDir }), error => error === reason);
  assert.deepEqual((await readdir(cacheDir)).filter(name => !name.endsWith(".build.lock")), []);
});

test("a replacement cleans dead-process pins and keeps live consumers", async t => {
  const { archive, cacheDir, replace } = await fixture(t);
  await using root = await prepareRoot(archive, { cacheDir });
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(child, "exit");
  const abandoned = join(cacheDir, `${basename(dirname(root.image)).split(".")[0]}.${child.pid}.${randomUUID()}.pin`);
  await mkdir(abandoned, { mode: 0o700 });
  await fsPromises.link(root.image, join(abandoned, "root.img"));
  await replace();
  await using replacement = await prepareRoot(archive, { cacheDir });
  await assert.rejects(stat(abandoned), { code: "ENOENT" });
  assert.equal(await stamp(root.image), root.sha256);
  assert.equal(await stamp(replacement.image), replacement.sha256);
});

test("container cache hits keep the image while exporting nothing", async t => {
  const { archive, cacheDir } = await fixture(t);
  let exports = 0;
  const exportArchive = async output => { exports++; await fsPromises.copyFile(archive, output); };
  await using first = await prepareContainerRoot("container-identity", "linux/arm64", "fixture", exportArchive, { cacheDir });
  await using second = await prepareContainerRoot("container-identity", "linux/arm64", "fixture", exportArchive, { cacheDir });
  assert.equal(exports, 1);
  assert.equal(second.cache, "hit");
  assert.equal(await stamp(second.image), first.sha256);
  await first[Symbol.asyncDispose]();
  assert.equal(await stamp(second.image), first.sha256);
});

test("a pending local native startup holds its root through replacement and releases it on failure", async t => {
  const { directory, archive, cacheDir, replace } = await fixture(t);
  const root = await prepareRoot(archive, { cacheDir });
  await root[Symbol.asyncDispose]();
  const mount = join(directory, "mount");
  await mkdir(mount);
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const reason = new Error("controlled mount startup failure");
  t.after(() => resume.resolve());
  intercept(t, "stat", async (original, path, ...args) => {
    if (path === mount) { entered.resolve(); await resume.promise; throw reason; }
    return original(path, ...args);
  });
  const home = process.env.FABRIC_HOME;
  process.env.FABRIC_HOME = directory;
  try {
    const { localNative } = await import("../../cli/src/local.ts");
    const running = localNative({ root: archive, command: ["true"], size: {} },
      { signal: t.signal, stdout() {}, stderr() {}, report() {} }, [{ host: mount, guest: "/work" }]);
    const failed = assert.rejects(running, error => error === reason);
    await entered.promise;
    const [held] = await pins(cacheDir);
    const image = join(cacheDir, held, "root.img");
    await replace();
    await using replacement = await prepareRoot(archive, { cacheDir });
    assert.equal(await stamp(image), root.sha256, "the startup has not opened its disk yet");
    resume.resolve();
    await failed;
    await assert.rejects(stat(image), { code: "ENOENT" });
    assert.equal(await stamp(replacement.image), replacement.sha256);
  } finally {
    resume.resolve();
    if (home === undefined) delete process.env.FABRIC_HOME;
    else process.env.FABRIC_HOME = home;
  }
});

test("a same-size replacement with restored mtime invalidates local and fleet root lookup", async t => {
  const { archive, cacheDir } = await fixture(t);
  const time = new Date("2026-01-01T00:00:00Z");
  await fsPromises.utimes(archive, time, time);
  await using first = await prepareRoot(archive, { cacheDir });
  const next = archive + ".next";
  await writeFile(next, tar([{ path: "version", data: "two" }]));
  await fsPromises.utimes(next, time, time);
  await fsPromises.rename(next, archive);
  await using stale = await cachedRootSource(archive, cacheDir);
  assert.equal(stale, undefined);
  await using second = await prepareRoot(archive, { cacheDir });
  assert.notEqual(second.sha256, first.sha256);
  assert.equal(await stamp(second.image), second.sha256);
});
