import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { publishPeerReleases } from "../src/peer-releases.ts";

const publisher = `SHA256:${"c".repeat(64)}`;

function manifest(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    schema: 1,
    publisher,
    files: [{ path: "index.js", sha256: "a".repeat(64), bytes: 12 }],
    capabilities: {
      "fabric.example": { expose: "./example", contract: 2 },
    },
    kernels: [],
    ...overrides,
  });
}

async function releaseDirectory(t: { after: (fn: () => Promise<void>) => void }, contents = manifest()) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-peer-release-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "artifact-manifest.json"), contents);
  return directory;
}

test("publishPeerReleases advertises the sealed manifest digest and parsed capabilities without paths", async t => {
  const directory = await releaseDirectory(t);
  const contents = await readFile(join(directory, "artifact-manifest.json"));
  const assets = await publishPeerReleases([directory], async () => new Set());
  t.after(() => assets.close());

  assert.equal(assets.publishedReleases.length, 1);
  const release = assets.publishedReleases[0]!;
  assert.equal(release.publisher, publisher);
  assert.equal(release.artifactManifest, createHash("sha256").update(contents).digest("hex"));
  assert.deepEqual({ ...release.capabilities["fabric.example"] }, { expose: "./example", contract: 2 });
  assert.equal(JSON.stringify(assets.publishedReleases).includes(directory), false);
});

test("publishPeerReleases rejects malformed sealed capability bindings and duplicate digests", async t => {
  const invalid = await releaseDirectory(t, manifest({
    capabilities: { "fabric.example": { expose: "example", contract: 2 } },
  }));
  await assert.rejects(publishPeerReleases([invalid], async () => new Set()), /normalized Module Federation expose/);

  const first = await releaseDirectory(t);
  const second = await releaseDirectory(t);
  await assert.rejects(
    publishPeerReleases([first, second], async () => new Set()),
    /is published twice/,
  );
});
