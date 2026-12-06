// Seal two real Module Federation releases and prove a running consumer adopts the second one.
//   node scripts/release-smoke.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createInstance } from "@module-federation/enhanced/runtime";
import { fabricRemotes, ReleaseRefused } from "@fabric/client";
import { RELEASE_NAME_PLACEHOLDER } from "@fabric/client/release/bytes";
import { sealRelease } from "@fabric/client/release/seal";

const root = join(import.meta.dirname, "..");
// The build plugin and the runtime must both be the version the checkout pins.
const federationVersion = JSON.parse(await readFile(join(root, "package.json"), "utf8")).devDependencies["@module-federation/rsbuild-plugin"];
const exec = promisify(execFile);
const runtimePackage = JSON.parse(await readFile(join(root, "node_modules/@module-federation/enhanced/package.json"), "utf8"));
const runtimeVersion = runtimePackage.version;
const publisher = `SHA256:${createHash("sha256").update("fabric-release-publisher").digest("hex")}`;
const otherPublisher = `SHA256:${createHash("sha256").update("fabric-release-other").digest("hex")}`;
const rsbuild = join(root, "node_modules/@rsbuild/core/bin/rsbuild.js");
const guestResult = { exitCode: 0, signal: null, stdout: "Linux aarch64\n", stderr: "" };
const runCapability = { expose: "./run", contracts: [1] };
const consumerConfig = join(root, "demos/consumer/release/rsbuild.consumer.mjs");

function bootCount() {
  const boot = globalThis.__fabricReleaseBoot;
  return Array.isArray(boot) ? boot.length : 0;
}

async function buildRemote(out, label, snapshots) {
  const config = snapshots ? "demos/consumer/release/rsbuild.fabric.mjs" : "rsbuild.config.mjs";
  await exec(process.execPath, [rsbuild, "build", "-c", config, "--environment", "node"], {
    cwd: root,
    env: {
      ...process.env,
      UNKERNEL_REMOTE_NAME: RELEASE_NAME_PLACEHOLDER,
      UNKERNEL_BUILD_DIR: out,
    },
  });
  const directory = join(out, "node");
  const entry = join(directory, "remoteEntry.js");
  const code = await readFile(entry, "utf8");
  await writeFile(entry, `(globalThis.__fabricReleaseBoot ??= []).push(${JSON.stringify(label)});\n${code}`);
  const kernel = await readFile(join(directory, "unkernel.wasm"));
  const sealed = await sealRelease(directory, {
    publisher,
    capabilities: {
      "fabric.run": runCapability,
      ...(snapshots ? { "acme.snapshots": { expose: "./snapshots", contracts: [1] } } : {}),
    },
    kernels: [createHash("sha256").update(kernel).digest("hex")],
  });
  const manifest = JSON.parse(await readFile(join(directory, "mf-manifest.json"), "utf8"));
  assert.equal(manifest.metaData.pluginVersion, federationVersion);
  return { ...sealed, directory };
}

async function refuse(gate, directory, kind, capability) {
  const before = bootCount();
  await assert.rejects(
    () => gate.adopt(directory, capability === undefined ? undefined : { capability }),
    (error) => error instanceof ReleaseRefused && error.kind === kind,
  );
  assert.equal(bootCount(), before);
}

const work = await mkdtemp(join(tmpdir(), "fabric-release-"));
try {
  assert.equal(runtimeVersion, federationVersion);
  const sealedA = await buildRemote(join(work, "a"), "A", false);
  const sealedB = await buildRemote(join(work, "b"), "B", true);
  const builtA = sealedA.directory;
  const builtB = sealedB.directory;
  assert.notEqual(sealedA.digest, sealedB.digest);
  const pins = [
    { publisher, artifactManifest: sealedA.digest },
    { publisher, artifactManifest: sealedB.digest },
  ];
  const policy = { contracts: { "fabric.run": [1, 2] }, unknownContracts: [1] };

  const libraryCache = join(work, "library-cache");
  const library = fabricRemotes({ cache: libraryCache, pins, ...policy });
  createInstance({ name: "fabric_library", remotes: [], plugins: [library] });
  const before = bootCount();
  await library.adopt(builtA);
  assert.equal(bootCount(), before, "adopting a release executed its container");
  const libraryJob = await library.submit({ capability: "fabric.run", verb: "run", input: { command: "uname", args: ["-sm"] }, release: sealedA.digest });
  assert.equal(libraryJob.release, sealedA.digest);
  assert.deepEqual({ ...libraryJob.value }, guestResult);
  assert.ok(bootCount() > before);

  const consumerOut = join(work, "consumer");
  const consumerCache = join(work, "consumer-cache");
  const configPath = join(work, "consumer.json");
  await writeFile(configPath, JSON.stringify({
    cache: consumerCache,
    pins,
    ...policy,
    runtime: runtimeVersion,
    releaseA: builtA,
    releaseB: builtB,
    digestA: sealedA.digest,
    digestB: sealedB.digest,
  }));
  await exec(process.execPath, [rsbuild, "build", "-c", consumerConfig], {
    cwd: root,
    env: { ...process.env, FABRIC_CONSUMER_OUT: consumerOut },
  });
  const consumerManifest = JSON.parse(await readFile(join(consumerOut, "mf-manifest.json"), "utf8"));
  assert.equal(consumerManifest.metaData.pluginVersion, federationVersion);
  assert.equal(consumerManifest.name, "fabric_consumer");
  const { stdout } = await exec(process.execPath, [join(consumerOut, "index.js")], {
    cwd: work,
    env: { ...process.env, FABRIC_RELEASE_CONFIG: configPath },
  });
  const consumer = JSON.parse(stdout);
  assert.equal(consumer.runtime, federationVersion);
  assert.deepEqual(consumer.afterAdopt, consumer.before);
  assert.deepEqual(consumer.first, { release: sealedA.digest, value: guestResult });
  assert.deepEqual(consumer.second, { release: sealedB.digest, value: { name: "guest-7", release: "B" } });
  assert.deepEqual(consumer.again, { release: sealedA.digest, value: guestResult });
  assert.deepEqual(consumer.onB, { release: sealedB.digest, value: guestResult });
  assert.ok(consumer.boot.includes("A") && consumer.boot.includes("B"));
  const kernel = await library.readAsset(sealedA.digest, "unkernel.wasm");
  assert.equal(createHash("sha256").update(kernel).digest("hex"), sealedA.manifest.kernels[0]);

  const negative = fabricRemotes({ cache: join(work, "negative-cache"), pins, ...policy });
  createInstance({ name: "fabric_negative", remotes: [], plugins: [negative] });
  const tampered = join(work, "tampered");
  await cp(builtA, tampered, { recursive: true });
  const entry = join(tampered, "remoteEntry.js");
  const bytes = await readFile(entry);
  bytes[100] ^= 0xff;
  await writeFile(entry, bytes);
  await refuse(negative, tampered, "digest-mismatch");

  const untrustedDir = join(work, "untrusted");
  await cp(builtA, untrustedDir, { recursive: true });
  const resealed = await sealRelease(untrustedDir, {
    publisher: otherPublisher,
    capabilities: { "fabric.run": runCapability },
    kernels: sealedA.manifest.kernels,
  });
  const untrustedGate = fabricRemotes({
    cache: join(work, "untrusted-cache"),
    pins: [{ publisher, artifactManifest: resealed.digest }],
    ...policy,
  });
  createInstance({ name: "fabric_untrusted", remotes: [], plugins: [untrustedGate] });
  await refuse(untrustedGate, untrustedDir, "untrusted-publisher");

  const unsupportedDir = join(work, "unsupported");
  await cp(builtA, unsupportedDir, { recursive: true });
  const unsupportedSeal = await sealRelease(unsupportedDir, {
    publisher,
    capabilities: { "fabric.run": { expose: "./run", contracts: [9] } },
    kernels: sealedA.manifest.kernels,
  });
  const unsupportedGate = fabricRemotes({
    cache: join(work, "unsupported-cache"),
    pins: [{ publisher, artifactManifest: unsupportedSeal.digest }],
    ...policy,
  });
  createInstance({ name: "fabric_unsupported", remotes: [], plugins: [unsupportedGate] });
  await refuse(unsupportedGate, unsupportedDir, "unsupported-contract", "fabric.run");

  console.log(JSON.stringify({
    runtime: runtimeVersion,
    library: libraryJob,
    consumer: { first: consumer.first, second: consumer.second, again: consumer.again, onB: consumer.onB },
    refused: ["digest-mismatch", "untrusted-publisher", "unsupported-contract"],
  }));
} finally {
  await rm(work, { recursive: true, force: true });
}
