import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, test } from "@rstest/core";
import { createInstance } from "@module-federation/enhanced/runtime";
import { adoptFrom, createFabric, loadFrom } from "@fabric/cli/sdk";
import { fabricRemotes, ReleaseRefused } from "@fabric/client";
import { loadNodeRemote } from "@fabric/client/node";
import { peerRelease } from "@fabric/client/release/peer";
import { parsePeerArtifactRequest, peerBulkBytes, peerOperation } from "@fabric/contract/peer";
import { PeerSessions } from "@fabric/peer";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { publishPeerReleases } from "@fabric/provider/peer-releases";
import { stampPath } from "@fabric/client/release/bytes";
import { skipReason } from "../capability-test.ts";
import { kernelMissing, remoteBuild } from "./build.ts";
import { unixSocketUnavailable } from "../../../packages/cli/test/support/unix-socket.ts";
import { startLoopbackFleet } from "../../../packages/cli/src/loopback-fleet.ts";
import { buildRelease, publisher, reseal } from "../../release-fixture.mjs";

let work;
let built;
let sealed;
let lazyChunk;
let sharedChunk;

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "fabric-gate-"));
  built = join(work, "built");
  sealed = await buildRelease(built, { lazy: true });
  const federation = JSON.parse(await readFile(join(built, "mf-manifest.json"), "utf8"));
  lazyChunk = federation.exposes.find((expose) => expose.path === "./lazy").assets.js.async[0];
  sharedChunk = federation.shared.find((shared) => shared.name === "fast-deep-equal").assets.js.sync[0];
  assert.ok(lazyChunk && sharedChunk);
});

afterAll(() => rm(work, { recursive: true, force: true }));

let hosts = 0;
// One process runs one container per release, so each test seals its own copy under a new digest.
async function resealed(t) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-gate-release-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  await cp(built, directory, { recursive: true });
  const digest = (await reseal(directory, `copy-${hosts}`)).digest;
  return { directory, digest };
}

async function adopted(t, { shared, cache } = {}) {
  const { directory, digest } = await resealed(t);
  if (cache === undefined) {
    cache = await mkdtemp(join(tmpdir(), "fabric-gate-cache-"));
    t.onTestFinished(() => rm(cache, { recursive: true, force: true }));
  }
  const gate = fabricRemotes({ cache, pins: [{ publisher, artifactManifest: digest }], contracts: { "fabric.run": 1 } });
  const host = createInstance({ name: `fabric_gate_host_${hosts++}`, remotes: [], plugins: [gate], shared });
  const release = await gate.adopt(directory);
  const cached = (path) => join(release.directory, stampPath(path, release.digest));
  return { gate, host, release, cached };
}

// Records every network request a test makes and answers with code that marks it ran.
function watchNetwork(t) {
  const requests = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return new Response("globalThis.__fabricFromNetwork = true; exports.ids = []; exports.modules = {};");
  };
  t.onTestFinished(() => {
    globalThis.fetch = original;
    delete globalThis.__fabricFromNetwork;
  });
  return requests;
}

function refused(error) {
  return error instanceof ReleaseRefused;
}

test("a release's lazy chunk and shared module load through the gate", async (t) => {
  const requests = watchNetwork(t);
  const { host, release } = await adopted(t);
  const lazy = await host.loadRemote(`${release.name}/lazy`);
  assert.deepEqual(await lazy.value(), { late: "late-L", equal: true });
  assert.deepEqual(requests, []);
});

test("a release entry in a nested directory loads its capability and lazy chunks", async (t) => {
  const { directory } = await resealed(t);
  const manifestPath = join(directory, "mf-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const entry = manifest.metaData.remoteEntry;
  const nested = "entry assets";
  const emitted = await readdir(directory);
  await mkdir(join(directory, nested));
  // Keep the emitted entry and its chunks together; only the manifest stays at the release root.
  for (const file of emitted) {
    if (file !== "mf-manifest.json" && file !== "artifact-manifest.json") {
      await rename(join(directory, file), join(directory, nested, file));
    }
  }
  entry.path = `${nested}/${entry.path}`;
  for (const item of [...manifest.exposes, ...manifest.shared]) {
    for (const assets of Object.values(item.assets)) {
      for (const kind of ["sync", "async"]) assets[kind] = assets[kind].map((path) => `${nested}/${path}`);
    }
  }
  await writeFile(manifestPath, JSON.stringify(manifest));
  const { digest } = await reseal(directory, `nested-${hosts}`);
  const cache = await mkdtemp(join(tmpdir(), "fabric nested cache "));
  t.onTestFinished(() => rm(cache, { recursive: true, force: true }));
  const gate = fabricRemotes({ cache, pins: [{ publisher, artifactManifest: digest }], contracts: { "fabric.run": 1 } });
  const host = createInstance({ name: `fabric_gate_host_${hosts++}`, remotes: [], plugins: [gate] });
  const release = await gate.adopt(directory);
  const opened = await gate.open({ capability: "fabric.run", release: release.digest });
  try {
    assert.deepEqual({ ...await opened.invoke("run", { id: "nested" }) }, { id: "nested", release: "L" });
    const lazy = await host.loadRemote(`${release.name}/lazy`);
    assert.deepEqual(await lazy.value(), { late: "late-L", equal: true });
  } finally {
    await opened.close();
  }
});

test("a verified capability stays open for repeated calls and direct same-process binding", async (t) => {
  const { gate, release } = await adopted(t);
  const opened = await gate.open({ capability: "fabric.run", release: release.digest });
  assert.equal(opened.release, release.digest);
  assert.equal(opened.contractVersion, 1);
  assert.equal(opened.descriptor.id, "fabric.run");
  assert.equal(typeof opened.instance.run, "function");
  assert.deepEqual(await opened.instance.run({ id: "direct" }), { id: "direct", release: "L" });
  for (const id of ["one", "two"]) {
    assert.deepEqual({ ...await opened.invoke("run", { id }) }, { id, release: "L" });
  }
  await opened.close();
  await assert.rejects(opened.invoke("run", { id: "closed" }), { name: "AbortError" });
});

test("a cached lazy chunk deleted after adoption is refused, not fetched", async (t) => {
  const requests = watchNetwork(t);
  const { host, release, cached } = await adopted(t);
  const lazy = await host.loadRemote(`${release.name}/lazy`);
  await unlink(cached(lazyChunk));
  await assert.rejects(() => lazy.value(), refused);
  assert.deepEqual(requests, []);
  assert.equal(globalThis.__fabricFromNetwork, undefined);
});

test("a cached chunk replaced after the container started is refused, not run", async (t) => {
  const requests = watchNetwork(t);
  const { host, release, cached } = await adopted(t);
  await host.loadRemote(`${release.name}/run`);
  await writeFile(cached(sharedChunk), "globalThis.__fabricPlanted = true; exports.ids = []; exports.modules = {};");
  t.onTestFinished(() => { delete globalThis.__fabricPlanted; });
  await assert.rejects(() => host.loadRemote(`${release.name}/lazy`), refused);
  assert.equal(globalThis.__fabricPlanted, undefined);
  assert.deepEqual(requests, []);
});

test("a release uses its own shared module, not one another provider put in the host's scope", async (t) => {
  const { host, release } = await adopted(t, {
    shared: {
      "fast-deep-equal": { version: "99.0.0", lib: () => () => "FROM-ANOTHER-PROVIDER", shareConfig: { singleton: false, requiredVersion: false } },
    },
  });
  const lazy = await host.loadRemote(`${release.name}/lazy`);
  assert.deepEqual(await lazy.value(), { late: "late-L", equal: true });
  assert.deepEqual(Object.keys(host.shareScopeMap.default["fast-deep-equal"]), ["99.0.0"]);
});

test("a release cannot require a package from outside its verified files", async (t) => {
  const cacheParent = await mkdtemp(join(tmpdir(), "fabric-gate-modules-"));
  t.onTestFinished(() => rm(cacheParent, { recursive: true, force: true }));
  // A package planted above the cache, where Node would resolve a bare require from the release.
  await mkdir(join(cacheParent, "node_modules/fabric-planted"), { recursive: true });
  await writeFile(join(cacheParent, "node_modules/fabric-planted/index.js"), "globalThis.__fabricPlanted = true; module.exports = 'PLANTED';");
  t.onTestFinished(() => { delete globalThis.__fabricPlanted; });
  const { host, release } = await adopted(t, { cache: join(cacheParent, "cache") });
  const lazy = await host.loadRemote(`${release.name}/lazy`);
  assert.equal(typeof lazy.load("node:path").join, "function");
  assert.throws(() => lazy.load("fabric-planted"), refused);
  assert.equal(globalThis.__fabricPlanted, undefined);
});

test("two gates share a container while either cache owner can finish first", async (t) => {
  for (const [retired, simultaneous] of [[0, false], [1, false], [1, true]]) {
    const { directory, digest } = await resealed(t);
    const owners = [];
    const owner = async (label) => {
      const cache = await mkdtemp(join(tmpdir(), `fabric-gate-${label}-`));
      t.onTestFinished(() => rm(cache, { recursive: true, force: true }));
      const gate = fabricRemotes({ cache, pins: [{ publisher, artifactManifest: digest }], contracts: { "fabric.run": 1 } });
      const host = createInstance({ name: `fabric_gate_host_${hosts++}`, remotes: [], plugins: [gate] });
      const release = await gate.adopt(directory);
      return { cache, host, release };
    };
    if (simultaneous) {
      owners.push(...await Promise.all([owner("first"), owner("second")]));
      await owners[0].host.loadRemote(`${owners[0].release.name}/run`);
    } else {
      owners.push(await owner("first"));
      await owners[0].host.loadRemote(`${owners[0].release.name}/run`);
      owners.push(await owner("second"));
    }
    await rm(owners[retired].cache, { recursive: true });
    const survivor = owners[1 - retired];
    const lazy = await survivor.host.loadRemote(`${survivor.release.name}/lazy`);
    assert.deepEqual(await lazy.value(), { late: "late-L", equal: true });
  }
});

test("an ordinary HTTP manifest remote still loads on a host with the gate", async (t) => {
  // The release's build, published as a plain remote: absolute public path, no seal, no pin.
  const served = await mkdtemp(join(tmpdir(), "fabric-gate-http-"));
  t.onTestFinished(() => rm(served, { recursive: true, force: true }));
  await cp(built, served, { recursive: true });
  const server = createServer(async (request, response) => {
    const body = await readFile(join(served, new URL(request.url, "http://x").pathname)).catch(() => undefined);
    response.writeHead(body === undefined ? 404 : 200).end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.onTestFinished(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}/`;
  const manifest = JSON.parse(await readFile(join(served, "mf-manifest.json"), "utf8"));
  manifest.metaData.publicPath = origin;
  await writeFile(join(served, "mf-manifest.json"), JSON.stringify(manifest));

  const cache = await mkdtemp(join(tmpdir(), "fabric-gate-cache-"));
  t.onTestFinished(() => rm(cache, { recursive: true, force: true }));
  const gate = fabricRemotes({ cache, pins: [] });
  const host = createInstance({
    name: `fabric_gate_host_${hosts++}`,
    remotes: [{ name: manifest.name, entry: `${origin}mf-manifest.json`, type: "script" }],
    plugins: [gate],
  });
  const run = await host.loadRemote(`${manifest.name}/run`);
  assert.equal(run.descriptor.id, "fabric.run");
});

// A build with no `shared` key never initialises sharing, so the container never registers plugins passed
// in its init options: the gate has to reach the container's runtime another way.
test("a release built without shared modules still loads every chunk through the gate", async (t) => {
  const requests = watchNetwork(t);
  const directory = await mkdtemp(join(tmpdir(), "fabric-gate-noshared-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const { digest } = await buildRelease(directory, { label: "N", noShared: true });
  const cache = await mkdtemp(join(tmpdir(), "fabric-gate-cache-"));
  t.onTestFinished(() => rm(cache, { recursive: true, force: true }));
  const gate = fabricRemotes({ cache, pins: [{ publisher, artifactManifest: digest }], contracts: { "fabric.run": 1 } });
  createInstance({ name: `fabric_gate_host_${hosts++}`, remotes: [], plugins: [gate] });
  const release = await gate.adopt(directory);
  const job = await gate.submit({ capability: "fabric.run", verb: "run", input: { id: "x" } });
  assert.equal(job.release, release.digest);
  assert.equal(job.value.release, "N");
  assert.deepEqual(requests, []);
  assert.equal(globalThis.__fabricFromNetwork, undefined);
});

test("a cached shared chunk deleted after adoption is refused as unverified, not with a bare file error", async (t) => {
  const requests = watchNetwork(t);
  const { host, release, cached } = await adopted(t);
  await unlink(cached(sharedChunk));
  await assert.rejects(() => host.loadRemote(`${release.name}/lazy`), (error) => refused(error) && error.kind === "unverified-load");
  assert.deepEqual(requests, []);
});

test("an enrolled release reads its chunks over a pinned session and refuses altered bytes before evaluation", async t => {
  const { directory, digest } = await resealed(t);
  const keys = await mkdtemp(join(tmpdir(), "fabric-peer-release-"));
  t.onTestFinished(() => rm(keys, { recursive: true, force: true }));
  const [exporter, caller] = await Promise.all(["exporter", "caller"].map(name => providerIdentity(join(keys, name))));
  const assets = await publishPeerReleases([directory], () => new Set([caller.id]));
  const paths = new Map();
  const completed = new Set();
  let alter;
  const inbound = new PeerSessions({ key: exporter, localLinks: [], admit: async peer => peer === caller.id,
    async handle(session, frame, body, signal) {
      if (frame.operation === peerOperation.artifactOpen) {
        const asked = parsePeerArtifactRequest(body);
        assert.ok(asked.ok);
        paths.set(frame.stream, asked.value.path);
      }
      const response = await assets.handle(session, frame, body, signal);
      if (frame.operation === peerOperation.artifactClose) paths.delete(frame.stream);
      if (frame.operation === peerOperation.read) {
        assert.equal(frame.requested, peerBulkBytes);
        completed.add(paths.get(frame.stream));
        if (paths.get(frame.stream) === alter) {
          const bytes = Buffer.from(response.body);
          bytes[0] ^= 1;
          return { body: bytes };
        }
      }
      return response;
    },
  });
  const outbound = new PeerSessions({ key: caller, localLinks: [], admit: async () => false, async handle() { return { error: 1 }; } });
  const server = createHttpsServer({ ...exporter, requestCert: true, minVersion: "TLSv1.3", rejectUnauthorized: false });
  server.on("upgrade", (request, socket, head) => { void inbound.accept(request, socket, head); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.onTestFinished(async () => {
    outbound.close();
    inbound.close();
    assets.close();
    await server[Symbol.asyncDispose]();
  });
  const target = { id: exporter.id, url: `https://127.0.0.1:${server.address().port}` };
  const pin = { publisher, artifactManifest: digest };
  const source = peerRelease(outbound, target, digest);
  const gate = fabricRemotes({ cache: join(keys, "cache"), pins: [pin] });
  const host = createInstance({ name: `fabric_gate_host_${hosts++}`, remotes: [], plugins: [gate] });
  const before = Object.keys(host.options.remotes).length;
  alter = lazyChunk;
  await assert.rejects(gate.adopt(source), error => error instanceof ReleaseRefused && error.kind === "digest-mismatch");
  assert.equal(Object.keys(host.options.remotes).length, before);
  assert.ok(completed.has(lazyChunk));
  completed.clear();
  alter = undefined;
  await assert.rejects(gate.adopt(source, { capability: "fabric.run", contractVersion: 2 }), { kind: "unsupported-contract" });
  assert.deepEqual([...completed], ["artifact-manifest.json"]);
  const release = await gate.adopt(source, { capability: "fabric.run", contractVersion: 1 });
  assert.deepEqual(await (await host.loadRemote(`${release.name}/lazy`)).value(), { late: "late-L", equal: true });
  assert.ok(completed.has(lazyChunk));
  assert.equal(paths.size, 0);
});

test.skipIf(Boolean(unixSocketUnavailable))("cancelling provider discovery leaves the gate unused", skipReason(unixSocketUnavailable), async t => {
  const { loadFrom } = await import("@fabric/cli/sdk");
  const { listenControl } = await import("../../../packages/cli/src/control-socket.ts");
  const home = await mkdtemp(join(tmpdir(), "fabric-cancel-release-"));
  t.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const asked = Promise.withResolvers();
  const listener = await listenControl(createServer((_, response) => asked.resolve(response)), home);
  t.onTestFinished(() => listener[Symbol.asyncDispose]());
  const gate = fabricRemotes({ cache: join(home, "cache"), pins: [{ publisher, artifactManifest: sealed.digest }] });
  const host = createInstance({ name: `fabric_gate_host_${hosts++}`, remotes: [], plugins: [gate] });
  const stop = new AbortController();
  const options = { host, gate, home, digest: sealed.digest, signal: stop.signal };
  const loading = loadFrom("beta", "run", options);
  const response = await asked.promise;
  try {
    stop.abort(new Error("cancel discovery"));
    await assert.rejects(loading, error => error === stop.signal.reason);
    await assert.rejects(loadFrom("beta", "run", options), error => error === stop.signal.reason);
    assert.deepEqual(host.options.remotes, []);
  } finally {
    response.writeHead(503).end();
  }
});

const unavailable = kernelMissing || unixSocketUnavailable;
test.skipIf(Boolean(unavailable))("a peer's check policy selects the guest jobs from the changed paths", skipReason(unavailable), async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ["demos/consumer/checks.mjs"], {
    env: { ...process.env, UNKERNEL_BUILD_DIR: remoteBuild().path },
  });
  assert.match(stdout, /Loaded \.\/checks from fleet-2 [a-f0-9]{64}/);
  const [narrow, shared] = stdout.split("packages/client/src/span.ts => stdin, relay");
  assert.match(narrow, /PASS stdin on fleet-1/);
  assert.doesNotMatch(narrow, /PASS relay/);
  assert.match(shared, /PASS stdin on fleet-1/);
  assert.match(shared, /PASS relay on fleet-2/);
});

test.skipIf(Boolean(unavailable))("a consumer can route a pinned expose locally and call the provider's own instance", skipReason(unavailable), async () => {
  const demo = (...args) => promisify(execFile)(process.execPath, ["demos/consumer/peer.mjs", ...args], {
    env: { ...process.env, UNKERNEL_BUILD_DIR: remoteBuild().path },
  });
  const { stdout } = await demo();
  assert.match(stdout, /Consumer hook resolved team\/counter to \.\/counter/);
  assert.match(stdout, /Second connection to fleet-2 read 7\. Local count stayed at 3\./);
  await assert.rejects(demo("team/summary"), error => {
    assert.match(error.stderr, /This consumer only loads team\/counter/);
    assert.doesNotMatch(error.stdout, /ran in the consumer|Second connection/);
    return true;
  });
});

test.skipIf(Boolean(unavailable))("an enrolled provider name resolves a pinned release without a manifest URL", skipReason(unavailable), async t => {
  const { directory, digest } = await resealed(t);
  const prior = { home: process.env.FABRIC_HOME, dir: process.env.UNKERNEL_BUILD_DIR };
  const root = await mkdtemp(join(tmpdir(), "fabric-named-release-"));
  process.env.FABRIC_HOME = root;
  process.env.UNKERNEL_BUILD_DIR = remoteBuild().path;
  let fleet;
  try {
    fleet = await startLoopbackFleet(new AbortController().signal, ["--publish-release", directory]);
    await fleet.join("fleet-2");
    const home = fleet.home;
    const { openControl } = await loadNodeRemote(remoteBuild().disk, "control");
    const status = await openControl({ home }).status();
    const peer = status.machines.find(machine => machine.name === "fleet-2");
    assert.equal(peer?.state, "ready");
    assert.equal(peer.publishedReleases[0].artifactManifest, digest);
    assert.equal(peer.publishedReleases[0].publisher, publisher);
    assert.equal(peer.publishedReleases[0].capabilities["fabric.run"].contract, 1);
    const sdk = createFabric({ home, releases: { pins: [{ publisher, artifactManifest: digest }] } });
    try {
      const ads = await sdk.capabilities.list();
      assert.equal(ads.filter(ad => ad.name === "fabric.run").length, 2);
      const selected = await sdk.capabilities.load("fabric.run", 1, { from: peer.name });
      assert.equal(selected.origin.providerId, peer.id);
      assert.equal(selected.origin.artifactManifest, digest);
      assert.deepEqual(await (await selected.module.open()).run({ id: "automatic" }), { id: "automatic", release: "L" });
    } finally {
      await sdk.close();
    }
    const cache = join(fleet.directory, "cache");
    const gate = fabricRemotes({ cache, pins: [{ publisher, artifactManifest: digest }] });
    const stop = new AbortController();
    const reason = new Error("cancel during Federation loading");
    const host = createInstance({ name: `fabric_named_host_${hosts++}`, remotes: [], plugins: [gate, {
      name: "cancel_first_load",
      beforeRequest(args) { stop.abort(reason); return args; },
    }] });
    const options = { home, host, gate, digest };
    await assert.rejects(adoptFrom(gate, "absent", digest, { home }), /No ready provider named absent\..*fabric status/);
    await assert.rejects(loadFrom(peer.name, "run", { ...options, digest: sealed.digest }), { kind: "digest-mismatch" });
    await assert.rejects(loadFrom(peer.name, "run", { ...options, contractVersion: 2 }), /Name the capability/);
    await assert.rejects(loadFrom(peer.name, "run", { ...options, capability: "fabric.run", contractVersion: 2 }),
      { kind: "unsupported-contract" });
    assert.deepEqual(host.options.remotes, []);

    await assert.rejects(loadFrom(peer.name, "run", { ...options, signal: stop.signal }), error => error === reason);
    const run = await loadFrom(peer.name, "run", { ...options, capability: "fabric.run", contractVersion: 1 });
    assert.deepEqual(await (await run.open()).run({ id: "named" }), { id: "named", release: "L" });

    // The machine serving the release is independent of its publisher, even with a warm cache.
    const otherGate = fabricRemotes({ cache, pins: [{ publisher: peer.id, artifactManifest: digest }] });
    const otherHost = createInstance({ name: `fabric_named_host_${hosts++}`, remotes: [], plugins: [otherGate] });
    await assert.rejects(loadFrom(peer.id, "run", { ...options, gate: otherGate }), /gate on this host/);
    await assert.rejects(loadFrom(peer.id, "run", { ...options, gate: otherGate, host: otherHost }), { kind: "untrusted-publisher" });
    assert.deepEqual(otherHost.options.remotes, []);
    await assert.rejects(loadFrom(peer.id, "lazy", { ...options, capability: "fabric.run" }), { kind: "missing-expose" });
    const lazy = await loadFrom(peer.id, "lazy", options);
    assert.deepEqual(await lazy.value(), { late: "late-L", equal: true });
  } finally {
    await fleet?.[Symbol.asyncDispose]();
    if (prior.home === undefined) delete process.env.FABRIC_HOME; else process.env.FABRIC_HOME = prior.home;
    if (prior.dir === undefined) delete process.env.UNKERNEL_BUILD_DIR; else process.env.UNKERNEL_BUILD_DIR = prior.dir;
    await rm(root, { recursive: true, force: true });
  }
});
