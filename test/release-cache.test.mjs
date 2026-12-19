import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { appendFile, chmod, cp, mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { cacheRelease } from "@fabric/client/release/cache";
import { ReleaseRefused } from "@fabric/client";
import { buildRelease, publisher, reseal } from "./release-fixture.mjs";

const adopter = join(import.meta.dirname, "release-cache-adopter.mjs");

let work;
let built;
let sealed;

before(async () => {
  work = await mkdtemp(join(tmpdir(), "fabric-cache-"));
  built = join(work, "built");
  sealed = await buildRelease(built);
});

after(() => rm(work, { recursive: true, force: true }));

function pins() {
  return [{ publisher, artifactManifest: sealed.digest }];
}

async function sharedParent(t, mode) {
  const parent = await mkdtemp(join(tmpdir(), "fabric-cache-parent-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  await chmod(parent, mode);
  return parent;
}

test("a cache below a directory others can write without the sticky bit is refused", async (t) => {
  const parent = await sharedParent(t, 0o777);
  await assert.rejects(
    () => cacheRelease(built, { cache: join(parent, "cache"), pins: pins() }),
    /Release cache .* is below .* which others can write/,
  );
});

test("a cache below a sticky directory others can write is accepted", async (t) => {
  const parent = await sharedParent(t, 0o1777);
  const cached = await cacheRelease(built, { cache: join(parent, "cache"), pins: pins() });
  assert.equal(cached.digest, sealed.digest);
});

test("a cache two levels below an unsafe directory is refused", async (t) => {
  const parent = await sharedParent(t, 0o777);
  await assert.rejects(
    () => cacheRelease(built, { cache: join(parent, "a", "b", "cache"), pins: pins() }),
    /which others can write/,
  );
});

// The same release with its entry padded to 64 MiB, so writing it takes long enough to race.
async function large(t) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-cache-large-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(built, directory, { recursive: true });
  const entry = join(directory, "remoteEntry.js");
  await appendFile(entry, `\n//${"x".repeat(64 * 1024 * 1024 - (await stat(entry)).size - 3)}`);
  const { digest } = await reseal(directory, "large");
  return { directory, digest };
}

async function privateCache(t) {
  const cache = await mkdtemp(join(tmpdir(), "fabric-cache-race-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  return cache;
}

function countedSource(reads) {
  return {
    digest: sealed.digest,
    async read(path) {
      reads.push(path);
      return readFile(join(built, path));
    },
  };
}

test("warm adoption validates cached files and transfers only the artifact manifest", async (t) => {
  const cache = await privateCache(t);
  const reads = [];
  const source = countedSource(reads);
  const first = await cacheRelease(source, { cache, pins: pins() });
  assert.ok(reads.includes("mf-manifest.json"));
  assert.ok(reads.includes("remoteEntry.js"));
  reads.length = 0;
  const second = await cacheRelease(source, { cache, pins: pins() });
  assert.equal(second.directory, first.directory);
  assert.deepEqual(reads, ["artifact-manifest.json"]);

  await unlink(join(first.directory, "remoteEntry.js"));
  reads.length = 0;
  await cacheRelease(source, { cache, pins: pins() });
  assert.deepEqual(reads, ["artifact-manifest.json", "remoteEntry.js"]);

  await writeFile(join(first.directory, "remoteEntry.js"), "changed cached bytes");
  reads.length = 0;
  await assert.rejects(
    () => cacheRelease(source, { cache, pins: pins() }),
    error => error instanceof ReleaseRefused && error.kind === "digest-mismatch" && error.path === "remoteEntry.js",
  );
  assert.deepEqual(reads, ["artifact-manifest.json"]);
});

test("concurrent same-cache adopters share each executable transfer and keep their own source", async (t) => {
  const cache = await privateCache(t);
  const firstReads = [], secondReads = [];
  const firstSource = countedSource(firstReads), secondSource = countedSource(secondReads);
  const [first, second] = await Promise.all([
    cacheRelease(firstSource, { cache, pins: pins() }),
    cacheRelease(secondSource, { cache, pins: pins() }),
  ]);
  assert.equal(first.directory, second.directory);
  assert.equal(first.source, firstSource);
  assert.equal(second.source, secondSource);
  const all = [...firstReads, ...secondReads];
  for (const path of new Set(all)) assert.equal(all.filter(value => value === path).length, path === "artifact-manifest.json" ? 2 : 1, path);
  assert.ok(all.includes("remoteEntry.js"));
});

test("a cancelled adopter waiting on the same cache settles while its owner is still preparing", async (t) => {
  const cache = await privateCache(t);
  const entryStarted = Promise.withResolvers(), continueEntry = Promise.withResolvers();
  const source = {
    digest: sealed.digest,
    async read(path) {
      if (path === "remoteEntry.js") {
        entryStarted.resolve();
        await continueEntry.promise;
      }
      return readFile(join(built, path));
    },
  };
  const first = cacheRelease(source, { cache, pins: pins() });
  await entryStarted.promise;
  const controller = new AbortController();
  const queued = Promise.withResolvers();
  const subscribe = controller.signal.addEventListener;
  t.mock.method(controller.signal, "addEventListener", function (type, ...args) {
    const result = Reflect.apply(subscribe, this, [type, ...args]);
    if (type === "abort") queued.resolve();
    return result;
  });
  const reason = new Error("cancel follower");
  const second = cacheRelease(countedSource([]), {
    cache, pins: pins(), signal: controller.signal,
  });
  const refused = assert.rejects(second, error => error === reason);
  try {
    // The follower has installed its cancellation subscription while the owner remains held.
    await queued.promise;
    controller.abort(reason);
    await refused;
  } finally {
    continueEntry.resolve();
    await first;
  }
  assert.equal((await cacheRelease(countedSource([]), { cache, pins: pins() })).digest, sealed.digest);
});

test("aborting an active cache owner releases its follower before an uncooperative source settles", async (t) => {
  const cache = await privateCache(t);
  const entryStarted = Promise.withResolvers(), heldEntry = Promise.withResolvers();
  const controller = new AbortController();
  const reason = new Error("cancel active owner");
  let sourceSettled = false;
  const source = {
    digest: sealed.digest,
    async read(path) {
      if (path === "remoteEntry.js") {
        entryStarted.resolve();
        try { return await heldEntry.promise; }
        finally { sourceSettled = true; }
      }
      return readFile(join(built, path));
    },
  };
  const first = cacheRelease(source, { cache, pins: pins(), signal: controller.signal });
  const cancelled = assert.rejects(first, error => error === reason);
  await entryStarted.promise;
  const reads = [];
  const followerSource = countedSource(reads);
  const follower = cacheRelease(followerSource, { cache, pins: pins() });
  try {
    controller.abort(reason);
    await cancelled;
    const release = await follower;
    assert.equal(sourceSettled, false);
    assert.equal(release.source, followerSource);
    assert.ok(reads.includes("remoteEntry.js"));
  } finally {
    heldEntry.reject(new Error("late source failure"));
    // Drain the late source rejection; node:test reports any unhandled task rejection.
    await new Promise(resolve => setImmediate(resolve));
    await Promise.allSettled([first, follower]);
  }
  assert.equal(sourceSettled, true);
});

test("six processes adopting one large release at once all succeed", async (t) => {
  const { directory, digest } = await large(t);
  const cache = await privateCache(t);
  const results = await Promise.all(Array.from({ length: 6 }, async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [adopter, directory, cache, digest]);
    return stdout.trim();
  }));
  assert.deepEqual(results, Array(6).fill("ok"));
});

test("an adopter killed while writing leaves no partial file under a final name", async (t) => {
  const { directory, digest } = await large(t);
  const cache = await privateCache(t);
  const child = spawn(process.execPath, [adopter, directory, cache, digest], { stdio: "ignore" });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const target = join(cache, digest, "remoteEntry.js");
  // Kill it as soon as the entry, or a temporary file beside it, starts to appear.
  for (;;) {
    const names = await readdir(join(cache, digest)).catch(() => []);
    if (names.some((name) => name.includes("remoteEntry.js"))) break;
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  child.kill("SIGKILL");
  await exited;
  const size = await stat(target).then((info) => info.size, () => undefined);
  assert.ok(size === undefined || size === 64 * 1024 * 1024, `a partial ${size}-byte remoteEntry.js was left under its final name`);
  const cached = await cacheRelease(directory, { cache, pins: [{ publisher, artifactManifest: digest }] });
  assert.equal(cached.digest, digest);
});
