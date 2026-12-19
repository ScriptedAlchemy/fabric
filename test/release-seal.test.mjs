import "./private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createInstance } from "@module-federation/enhanced/runtime";
import { fabricRemotes, ReleaseRefused } from "@fabric/client";
import { RELEASE_NAME_PLACEHOLDER } from "@fabric/client/release/bytes";
import { cacheRelease, readReleaseFile } from "@fabric/client/release/cache";
import { sealRelease } from "@fabric/client/release/seal";
import { parseArtifactManifestJson } from "@fabric/contract";

const publisher = `SHA256:${"c".repeat(64)}`;
const otherPublisher = `SHA256:${"d".repeat(64)}`;

function federationManifest(scripts) {
  const name = RELEASE_NAME_PLACEHOLDER;
  return JSON.stringify({
    id: name,
    name,
    metaData: {
      name,
      globalName: name,
      publicPath: "/",
      remoteEntry: { name: "remoteEntry.js", path: "", type: "commonjs-module" },
      types: { path: "", name: "" },
      pluginVersion: "2.9.7",
    },
    shared: [],
    remotes: [],
    exposes: [{
      id: `${name}:run`,
      name: "run",
      path: "./run",
      assets: { js: { sync: scripts, async: [] }, css: { sync: [], async: [] } },
    }],
  });
}

async function tree(t) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-seal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const chunk = `__federation_expose_run${RELEASE_NAME_PLACEHOLDER}.js`;
  const marker = Buffer.from("marker");
  await writeFile(join(directory, "remoteEntry.js"), `not javascript ${RELEASE_NAME_PLACEHOLDER}`);
  await writeFile(join(directory, chunk), `chunk ${RELEASE_NAME_PLACEHOLDER}`);
  await writeFile(join(directory, "marker.bin"), marker);
  await writeFile(join(directory, "mf-manifest.json"), federationManifest([chunk]));
  return { directory, chunk, marker };
}

async function seal(directory) {
  const marker = await readFile(join(directory, "marker.bin"));
  return sealRelease(directory, {
    publisher,
    capabilities: { "fabric.run": { expose: "./run", contract: 1 } },
    kernels: [createHash("sha256").update(marker).digest("hex")],
  });
}

test("a release pin covers task requirements and is independent of field order", async t => {
  const { directory } = await tree(t);
  const run = { expose: "./run", contract: 1 };
  const sealTask = task => sealRelease(directory, {
    publisher, capabilities: { "fabric.run": { ...run, task } }, kernels: [],
  });
  const task = { requires: ["arm", "host=linux"], cpus: 2, execution: "guest" };
  const first = sealTask(task);
  task.requires[0] = "x64";
  const sealed = await first;
  const parsed = parseArtifactManifestJson(await readFile(join(directory, "artifact-manifest.json"), "utf8"));
  assert.ok(parsed.ok);
  const reordered = { execution: "guest", cpus: 2, requires: ["arm", "host=linux"] };
  assert.deepEqual({ ...parsed.value.capabilities["fabric.run"].task }, reordered);
  assert.equal((await sealTask(reordered)).digest, sealed.digest);
  assert.notEqual((await sealTask(task)).digest, sealed.digest);
  await assert.rejects(sealTask({ ...task, env: undefined }), { kind: "invalid-manifest", path: "$.capabilities.fabric.run.task.env" });
  await assert.rejects(sealRelease(directory, {
    publisher, capabilities: { "fabric.run": { ...run, cpus: 1 } }, kernels: [],
  }), { kind: "invalid-manifest", path: "$.capabilities.fabric.run.cpus" });
});

test("sealing is stable and the cache stamps the digest into executable bytes", async (t) => {
  const { directory, chunk } = await tree(t);
  const first = await seal(directory);
  const second = await seal(directory);
  assert.equal(second.digest, first.digest);
  assert.equal(first.name, `fabric_${first.digest}`);
  const cache = await mkdtemp(join(tmpdir(), "fabric-cache-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const cached = await cacheRelease(directory, { cache, pins: [{ publisher, artifactManifest: first.digest }] });
  const stamped = await readFile(join(cached.directory, chunk.replaceAll(RELEASE_NAME_PLACEHOLDER, first.name)));
  assert.match(stamped.toString(), new RegExp(first.name));
  assert.equal(stamped.includes(RELEASE_NAME_PLACEHOLDER), false);
  assert.equal((await readdir(cached.directory)).includes("marker.bin"), false);
  const marker = await readReleaseFile(cached, "marker.bin");
  assert.equal(Buffer.from(marker).toString(), "marker");
  assert.equal((await readdir(cached.directory)).includes("marker.bin"), true);
  const lazyCache = await mkdtemp(join(tmpdir(), "fabric-lazy-"));
  t.after(() => rm(lazyCache, { recursive: true, force: true }));
  const lazy = await cacheRelease(directory, { cache: lazyCache, pins: [{ publisher, artifactManifest: first.digest }] });
  await writeFile(join(directory, "marker.bin"), "changed");
  await assert.rejects(
    () => readReleaseFile(lazy, "marker.bin"),
    (error) => error instanceof ReleaseRefused && error.kind === "digest-mismatch" && error.path === "marker.bin",
  );
  assert.equal((await readdir(lazy.directory)).includes("marker.bin"), false);
  await writeFile(join(directory, "marker.bin"), "marker");
  const kept = await readFile(join(cached.directory, "remoteEntry.js"));
  await writeFile(join(directory, "remoteEntry.js"), "tampered");
  const warm = await cacheRelease(directory, { cache, pins: [{ publisher, artifactManifest: first.digest }] });
  assert.equal(warm.digest, first.digest);
  const emptyCache = await mkdtemp(join(tmpdir(), "fabric-refetch-"));
  t.after(() => rm(emptyCache, { recursive: true, force: true }));
  await assert.rejects(
    () => cacheRelease(directory, { cache: emptyCache, pins: [{ publisher, artifactManifest: first.digest }] }),
    (error) => error instanceof ReleaseRefused && error.kind === "digest-mismatch",
  );
  assert.deepEqual(await readFile(join(cached.directory, "remoteEntry.js")), kept);
});

test("an untrusted publisher, a digest mismatch, and an unsupported contract are refused before caching code", async (t) => {
  const { directory } = await tree(t);
  const sealed = await seal(directory);
  const cache = await mkdtemp(join(tmpdir(), "fabric-refuse-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const pin = { publisher, artifactManifest: sealed.digest };
  const untrusted = fabricRemotes({
    cache,
    pins: [{ publisher: otherPublisher, artifactManifest: sealed.digest }],
    contracts: { "fabric.run": 1 },
  });
  createInstance({ name: "refuse_untrusted", remotes: [], plugins: [untrusted] });
  await assert.rejects(() => untrusted.adopt(directory), (error) => error instanceof ReleaseRefused && error.kind === "untrusted-publisher");

  const mismatched = fabricRemotes({ cache, pins: [{ publisher, artifactManifest: "ab".repeat(32) }], contracts: { "fabric.run": 1 } });
  createInstance({ name: "refuse_digest", remotes: [], plugins: [mismatched] });
  await assert.rejects(() => mismatched.adopt(directory), (error) => error instanceof ReleaseRefused && error.kind === "digest-mismatch");

  await writeFile(join(directory, "remoteEntry.js"), "tampered-entry");
  const flipped = fabricRemotes({ cache, pins: [pin], contracts: { "fabric.run": 1 } });
  createInstance({ name: "refuse_flipped", remotes: [], plugins: [flipped] });
  await assert.rejects(() => flipped.adopt(directory), (error) => error instanceof ReleaseRefused && error.kind === "digest-mismatch" && error.path === "remoteEntry.js");

  await writeFile(join(directory, "remoteEntry.js"), `not javascript ${RELEASE_NAME_PLACEHOLDER}`);
  const unsupported = fabricRemotes({ cache, pins: [pin], contracts: { "fabric.run": 2 } });
  createInstance({ name: "refuse_contract", remotes: [], plugins: [unsupported] });
  await assert.rejects(
    () => unsupported.adopt(directory, { capability: "fabric.run" }),
    (error) => error instanceof ReleaseRefused && error.kind === "unsupported-contract",
  );
  assert.deepEqual(await readdir(cache), []);
});

test("opaque assets retain their sealed bytes when first read and when read from cache", async (t) => {
  const { directory } = await tree(t);
  const assets = new Map([
    ["opaque.bin", Buffer.concat([Buffer.from([0, 255, 127]), Buffer.from(RELEASE_NAME_PLACEHOLDER), Buffer.from([128, 0])])],
    ["data.json", Buffer.from(JSON.stringify({ name: RELEASE_NAME_PLACEHOLDER }))],
    ["notes.txt", Buffer.from(`before ${RELEASE_NAME_PLACEHOLDER} after\n`)],
  ]);
  for (const [path, bytes] of assets) await writeFile(join(directory, path), bytes);
  const sealed = await seal(directory);
  const cache = await mkdtemp(join(tmpdir(), "fabric-opaque-cache-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const release = await cacheRelease(directory, { cache, pins: [{ publisher, artifactManifest: sealed.digest }] });
  for (const [path, expected] of assets) {
    assert.equal((await readdir(release.directory)).includes(path), false);
    assert.deepEqual(Buffer.from(await readReleaseFile(release, path)), expected);
    // A subsequent read must verify the unchanged cached bytes without going back to the source.
    await writeFile(join(directory, path), "source changed after caching");
    assert.deepEqual(Buffer.from(await readReleaseFile(release, path)), expected);
    assert.deepEqual(await readFile(join(release.directory, path)), expected);
  }
});

test("sealing refuses a symlink instead of leaving it out of the manifest", async (t) => {
  for (const [name, target] of [["linked.js", "remoteEntry.js"], ["linked-dir", "."]]) {
    const { directory } = await tree(t);
    await symlink(target, join(directory, name));
    await assert.rejects(
      () => seal(directory),
      (error) => error instanceof ReleaseRefused && error.kind === "invalid-manifest" && error.path === name,
    );
  }
});

test("sealing requires a shared-module list and adoption verifies its chunks", async (t) => {
  const { directory } = await tree(t);
  const sealed = await seal(directory);
  const manifest = JSON.parse(await readFile(join(directory, "mf-manifest.json"), "utf8"));
  const cache = await mkdtemp(join(tmpdir(), "fabric-shared-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  delete manifest.shared;
  await writeFile(join(directory, "mf-manifest.json"), JSON.stringify(manifest));
  await assert.rejects(
    () => seal(directory),
    (error) => error instanceof ReleaseRefused && error.kind === "invalid-manifest" && error.path === "mf-manifest.json",
  );
  manifest.shared = [{ name: "dep", version: "1.0.0", assets: { js: { sync: ["unlisted.js"], async: [] }, css: { sync: [], async: [] } } }];
  await writeFile(join(directory, "mf-manifest.json"), JSON.stringify(manifest));
  const resealed = await seal(directory);
  assert.notEqual(resealed.digest, sealed.digest);
  await assert.rejects(
    () => cacheRelease(directory, { cache, pins: [{ publisher, artifactManifest: resealed.digest }] }),
    (error) => error instanceof ReleaseRefused && error.kind === "invalid-manifest" && error.path === "unlisted.js",
  );
});

test("adopting without a capability still refuses a release that does not declare the version the consumer speaks", async (t) => {
  const { directory } = await tree(t);
  const sealed = await sealRelease(directory, {
    publisher,
    capabilities: { "fabric.run": { expose: "./run", contract: 9 } },
    kernels: ["e".repeat(64)],
  });
  const cache = await mkdtemp(join(tmpdir(), "fabric-contract-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const gate = fabricRemotes({ cache, pins: [{ publisher, artifactManifest: sealed.digest }], contracts: { "fabric.run": 1 } });
  const host = createInstance({ name: "refuse_contract_bare", remotes: [], plugins: [gate] });
  await assert.rejects(() => gate.adopt(directory), (error) => error instanceof ReleaseRefused && error.kind === "unsupported-contract");
  assert.deepEqual(await readdir(cache), []);
  assert.deepEqual(host.options.remotes, []);
});
