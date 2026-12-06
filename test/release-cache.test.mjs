import assert from "node:assert/strict";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { cacheRelease } from "@fabric/client/release/cache";
import { buildRelease, publisher } from "./release-fixture.mjs";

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
