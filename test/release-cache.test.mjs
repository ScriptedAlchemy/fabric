import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { appendFile, chmod, cp, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { cacheRelease } from "@fabric/client/release/cache";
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
