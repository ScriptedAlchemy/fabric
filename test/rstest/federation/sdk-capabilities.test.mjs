import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "@rstest/core";
import { createFabric } from "@fabric/cli/sdk";
import { sealRelease } from "@fabric/client/release/seal";
import { guestArchitecture } from "@fabric/contract";
import { parsePeerArtifactRequest, peerOperation } from "@fabric/contract/peer";
import { PeerSessions } from "@fabric/peer";
import { publishPeerReleases } from "@fabric/provider/peer-releases";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { listenControl } from "../../../packages/cli/src/control-socket.ts";
import { unixSocketUnavailable } from "../../../packages/cli/test/support/unix-socket.ts";
import { buildRelease, publisher } from "../../release-fixture.mjs";
import { skipReason } from "../capability-test.ts";

const capability = "fabric.run";
const extraCapability = "fabric.extra";
const token = "a".repeat(43);
const hash = "1".repeat(64);

function json(res, body) {
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
}

async function release(directory, label, contract = 1, extra = {}) {
  const built = await buildRelease(directory, { label, lazy: true });
  const capabilities = { [capability]: { expose: "./run", contract }, ...extra };
  const unchanged = contract === 1 && Object.keys(extra).length === 0;
  const { digest } = unchanged ? built : await sealRelease(directory, { publisher, capabilities, kernels: [] });
  return { publisher, artifactManifest: digest, capabilities };
}

async function fleet(t, home, directories) {
  const caller = await providerIdentity(home);
  const assets = await publishPeerReleases(directories, () => new Set([caller.id]));
  t.onTestFinished(() => assets.close());
  const providers = [];
  let seed;
  for (const name of ["alpha", "beta"]) {
    const key = await providerIdentity(join(home, name));
    const peer = { name, id: key.id, ready: true, ads: [], opens: [] };
    providers.push(peer);
    const sessions = new PeerSessions({ key, localLinks: [], admit: async id => id === caller.id,
      async handle(session, frame, body, signal) {
        if (frame.operation === peerOperation.artifactOpen) {
          const parsed = parsePeerArtifactRequest(body);
          assert.ok(parsed.ok);
          peer.opens.push(parsed.value);
          await peer.onOpen?.();
        }
        return assets.handle(session, frame, body, signal);
      },
    });
    const server = createHttpsServer({ ...key, requestCert: true, minVersion: "TLSv1.3", rejectUnauthorized: false }, (req, res) => {
      switch (req.url) {
        case "/v1/membership/providers":
          return json(res, { fabricName: "fixture", self: { ...seed, name: providers[0].name },
            providers: providers.slice(1).map(peer => ({ ...peer.address, name: peer.name })) });
        case "/v1/membership/grants":
          return json(res, { token });
        case "/v1/membership/view":
          if (!peer.ready) return res.writeHead(503).end();
          return json(res, {
            capabilities: { schema: 1, id: peer.id, name: peer.name, host: createHash("sha256").update(peer.id).digest("hex"), platform: process.platform,
              architecture: guestArchitecture(process.arch), backends: [], unavailable: [], workspaces: [],
              limits: { cores: 1, capacitySlots: 1, maxGuestMemoryMiB: 64, maxSeconds: 10 }, publishedReleases: peer.ads,
              release: { name: `fabric_${hash}`, publisher: peer.id, version: "0.0.0", artifactManifest: hash } },
            offer: { provider: peer.id, freeCores: 1, freeSlots: 1, freeMemoryMiB: 64, freeGuestBudgetMiB: 64, at: Date.now() },
          });
        default:
          res.writeHead(404).end();
      }
    });
    server.on("upgrade", (req, socket, head) => { void sessions.accept(req, socket, head); });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.onTestFinished(async () => {
      sessions.close();
      await server[Symbol.asyncDispose]();
    });
    peer.address = { id: peer.id, url: `https://127.0.0.1:${server.address().port}` };
    seed ??= peer.address;
  }
  const control = await listenControl(createServer((_, res) => json(res, {
    enrollment: { schema: 1, seed, fabricName: "fixture", access: { id: caller.id, credential: token } },
    self: { id: caller.id, url: seed.url },
  })), home);
  t.onTestFinished(() => control[Symbol.asyncDispose]());
  return providers;
}

async function testHome(t) {
  const home = await mkdtemp(join(tmpdir(), "fabric-sdk-"));
  t.onTestFinished(async () => {
    delete globalThis.__fabricReleaseBoot;
    await rm(home, { recursive: true, force: true });
  });
  return home;
}

test.skipIf(Boolean(unixSocketUnavailable))("the SDK selects current pinned capabilities and checks the sealed release before loading", skipReason(unixSocketUnavailable), async t => {
  const home = await testHome(t);
  const directories = ["preferred", "backup", "untrusted"].map(name => join(home, name));
  const [preferred, backup, untrusted] = await Promise.all([
    release(directories[0], "sdk-preferred", 2), release(directories[1], "sdk-backup", 2), release(directories[2], "sdk-untrusted", 2),
  ]);
  const [first, second] = (await fleet(t, home, directories)).toSorted((a, b) => a.id.localeCompare(b.id, "en"));
  const pins = [preferred, backup].map(({ publisher, artifactManifest }) => ({ publisher, artifactManifest }));
  const fabric = createFabric({ home, releases: { pins } });
  t.onTestFinished(() => fabric.close());
  pins[0].artifactManifest = untrusted.artifactManifest;
  pins.reverse();
  first.ads = [backup, untrusted];
  second.ads = [preferred, backup];

  const ads = await fabric.capabilities.list();
  assert.deepEqual(ads.map(({ providerId, artifactManifest }) => [providerId, artifactManifest]), [
    [second.id, preferred.artifactManifest], [first.id, backup.artifactManifest], [second.id, backup.artifactManifest],
  ]);
  ads[0].expose = "./lazy";
  assert.deepEqual(first.opens, []);
  assert.deepEqual(second.opens, []);
  first.ads = [untrusted, { ...preferred, publisher: first.id }];
  await assert.rejects(fabric.capabilities.load(capability, 2, { from: first.id }), { kind: "unknown-capability" });
  assert.deepEqual(first.opens, []);
  assert.equal(globalThis.__fabricReleaseBoot, undefined);
  first.ads = [backup, untrusted];

  second.ads = [{ ...preferred, capabilities: { [capability]: { expose: "./run", contract: 1 } } }];
  await assert.rejects(fabric.capabilities.load(capability, 1), { kind: "unsupported-contract" });
  assert.deepEqual(second.opens.map(({ path }) => path), ["artifact-manifest.json"]);
  assert.deepEqual(first.opens, []);
  assert.equal(globalThis.__fabricReleaseBoot, undefined);

  second.ads = [{ ...preferred, capabilities: { [capability]: { expose: "./lazy", contract: 2 } } }];
  await assert.rejects(fabric.capabilities.load(capability, 2), { kind: "missing-expose" });
  assert.deepEqual(first.opens, []);
  assert.equal(globalThis.__fabricReleaseBoot, undefined);

  second.ads = [preferred, backup];
  const chosen = await fabric.capabilities.load(capability, 2);
  assert.deepEqual(chosen.origin, { providerId: second.id, providerName: second.name, publisher,
    artifactManifest: preferred.artifactManifest, expose: "./run", contractVersion: 2 });
  assert.deepEqual(await (await chosen.module.open()).run({ id: "selected" }), { id: "selected", release: "sdk-preferred" });
  const opens = second.opens.length;
  assert.equal((await fabric.capabilities.load(capability, 2)).module, chosen.module);
  assert.equal(second.opens.length, opens);

  second.ads = [backup];
  await fabric.capabilities.list();
  second.ads = [preferred, backup];
  assert.equal((await fabric.capabilities.load(capability, 2)).origin.providerId, second.id);
  assert.ok(second.opens.length > opens);
  assert.deepEqual(await readFile(join(home, "release-cache", preferred.artifactManifest, "artifact-manifest.json")),
    await readFile(join(directories[0], "artifact-manifest.json")));

  second.ads = [backup];
  assert.equal((await fabric.capabilities.load(capability, 2)).origin.providerId, first.id);
  assert.equal((await fabric.capabilities.load(capability, 2, { from: second.name })).origin.providerId, second.id);
  second.ready = false;
  await assert.rejects(fabric.capabilities.load(capability, 2, { from: second.id }), /unreachable/);
  assert.deepEqual(globalThis.__fabricReleaseBoot, ["sdk-preferred", "sdk-backup"]);
});

test.skipIf(Boolean(unixSocketUnavailable))("the SDK loads a multi-capability release and keeps pinned contract maps apart", skipReason(unixSocketUnavailable), async t => {
  const home = await testHome(t);
  const directories = ["two", "three"].map(name => join(home, name));
  const [two, three] = await Promise.all([
    release(directories[0], "sdk-extra-2", 1, { [extraCapability]: { expose: "./lazy", contract: 2 } }),
    release(directories[1], "sdk-extra-3", 1, { [extraCapability]: { expose: "./lazy", contract: 3 } }),
  ]);
  const [provider] = await fleet(t, home, directories);
  const pins = [two, three].map(({ publisher, artifactManifest }) => ({ publisher, artifactManifest }));
  const fabric = createFabric({ home, releases: { pins } });
  t.onTestFinished(() => fabric.close());

  provider.ads = [{ ...two, capabilities: { [capability]: { expose: "./run", contract: 1 },
    [extraCapability]: { expose: "./lazy", contract: 3 } } }];
  await assert.rejects(fabric.capabilities.load(capability, 1), { kind: "unsupported-contract" });
  assert.deepEqual(provider.opens.map(({ path }) => path), ["artifact-manifest.json"]);
  assert.equal(globalThis.__fabricReleaseBoot, undefined);

  provider.ads = [two];
  const first = await fabric.capabilities.load(capability, 1);
  assert.equal((await (await first.module.open()).run({ id: "two" })).release, "sdk-extra-2");

  provider.ads = [three];
  const second = await fabric.capabilities.load(capability, 1);
  assert.equal((await (await second.module.open()).run({ id: "three" })).release, "sdk-extra-3");
  assert.notEqual(second.module, first.module);
  assert.deepEqual(globalThis.__fabricReleaseBoot, ["sdk-extra-2", "sdk-extra-3"]);
});

test.skipIf(Boolean(unixSocketUnavailable))("the SDK cancels capability calls with the caller's reason or the client lifetime", skipReason(unixSocketUnavailable), async t => {
  const home = await testHome(t);
  const directory = join(home, "sealed");
  const pinned = await release(directory, "sdk-cancelled");
  const [provider] = await fleet(t, home, [directory]);
  provider.ads = [pinned];
  const fabric = createFabric({ home, releases: { pins: [pinned] } });
  t.onTestFinished(() => fabric.close());
  for (const stop of [new AbortController(), undefined]) {
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    provider.onOpen = () => { started.resolve(); return resume.promise; };
    const loading = fabric.capabilities.load(capability, 1, { signal: stop?.signal });
    const rejected = assert.rejects(loading, error => stop ? error === stop.signal.reason : error.message === "Fabric client closed.");
    try {
      await Promise.race([started.promise, rejected.then(() => assert.fail("The load ended before the peer opened a file"))]);
      if (stop) stop.abort(new Error("cancel release"));
      else await fabric.close();
      await rejected;
    } finally {
      resume.resolve();
    }
  }
  await assert.rejects(fabric.capabilities.list(), /Fabric client closed/);
  await assert.rejects(fabric.capabilities.load(capability, 1), /Fabric client closed/);
  assert.equal(globalThis.__fabricReleaseBoot, undefined);
});
