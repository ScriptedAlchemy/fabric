import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID, X509Certificate, createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createSecureContext } from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { membershipWire } from "@fabric/contract/membership";
import { PinnedRequestDispatched, pinnedRequest, readMembershipBody } from "@fabric/contract/membership-tls";
import { redeemInvite, membershipClient } from "@fabric/client/discovery-enrollment";
import { ProviderRegistry } from "@fabric/client/discovery-registry";
import { discoveredWorkspace } from "@fabric/client/discovered-workspace";
import { PeerJobClient } from "@fabric/client/peer-jobs";
import { PeerSessions } from "@fabric/peer";
import { EnrolledProviderPool, placeFleetJob } from "@fabric/client/provider-pool";
import { computeMembership } from "@fabric/provider/membership-service";
import { LocalMemberScopes, MemberStore, MembershipError } from "@fabric/provider/membership-store";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { createWorkspaceServer } from "@fabric/provider/workspace-provider";
import { guestSession, interruptedSession } from "../packages/cli/src/environment-session.ts";
import { createEntry, entryPath } from "../packages/cli/src/environment-store.ts";
import { locateSeed } from "../packages/cli/src/enrollment.ts";
import { openFleet } from "../packages/cli/src/fleet.ts";
import { fleetAdmission } from "../packages/cli/src/fleet-admission.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";
import { managedProviderFixture, previewVersion, startProvider } from "./managed-provider-fixture.mjs";
import { mainModule as cliBin } from "../packages/cli/src/build-dir.ts";
import { guestArchitecture } from "@fabric/contract";

const workspaceJob = { isolation: "process", command: "/bin/pwd", args: [], where: { kind: "workspace", cwd: "/workspace/work" } };
const guestJob = command => ({ isolation: "guest", command, args: [], where: { kind: "any" } });
const direct = async address => address;
const auth = token => ({ authorization: `Bearer ${token}` });

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), "fabric-membership-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function provider(t, name, key, workspaces, verify, authority, localScopes, {
  readAvailableMemoryMiB = () => 8192, hostCpuPercent, staleGuestOffer = false, roots, cpus = roots ? 8 : 1, allowGuestNetwork = false,
  host = createHash("sha256").update(key.id).digest("hex"),
} = {}) {
  const { id } = key;
  let address;
  const hash = "a".repeat(64);
  const guestBackend = { kind: "wasm", cost: "emulated", wasmKernel: hash, jit: false };
  const nativeBackend = { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: hash };
  const guestBackends = roots ? [guestBackend, nativeBackend] : [guestBackend];
  const maxMemoryMiB = roots ? 2048 : 64;
  const runs = [];
  const gate = new EventEmitter();
  let server;
  const membership = computeMembership({ id, authority, localScopes, verify, address: () => address,
    hostSample: async () => ({ identity: { id: hash, platform: process.platform, architecture: guestArchitecture(process.arch), architecture: process.arch,
      hardwareModel: "fixture", cores: 1 }, loadAverage: [0, 0, 0] }),
    offer: () => ({ provider: id, hostCpuPercent, freeCores: cpus, freeSlots: cpus,
      freeMemoryMiB: staleGuestOffer ? 128 : Math.min(maxMemoryMiB * cpus, server.freeMemoryMiB()),
      freeGuestBudgetMiB: server.freeGuestBudgetMiB(), at: Date.now(), ...(roots && { roots: roots.offer() }) }),
    capabilities: () => ({
      schema: 1, id, name, host, platform: process.platform, architecture: guestArchitecture(process.arch), workspaces: Object.keys(workspaces),
      release: { name: `fabric_${hash}`, publisher: id, version: "0.0.0", artifactManifest: hash },
      backends: [...guestBackends, { kind: "process", cost: "host-user", user: "fixture" }],
      ...(allowGuestNetwork && { directNetworking: true }),
      unavailable: [], limits: { cores: cpus, capacitySlots: cpus, maxGuestMemoryMiB: maxMemoryMiB, maxSeconds: 10 },
    }),
  });
  server = await createWorkspaceServer({ membership, providerId: id, name, workspaces, cpus, concurrency: cpus, guestBackends, roots, allowGuestNetwork,
    memoryFloorMiB: 1024, readAvailableMemoryMiB,
    tls: { cert: key.cert, key: key.key, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" },
    async startGuest({ command, args, backend }, { signal, onEvent }) {
      assert.ok(["fixture", "wait", "hold", "/bin/sh"].includes(command));
      if (command === "/bin/sh") assert.deepEqual(args, ["-c", "echo fixture"]);
      runs.push(command);
      starts.emit("guest", command);
      if (args[0] === "abort-after-boot") {
        onEvent({ type: "booted" });
        throw new DOMException("The operation was aborted", "AbortError");
      }
      if (command === "wait") {
        onEvent({ type: "booted" });
        await delay(5_000, undefined, { signal });
      }
      if (command === "hold") await once(gate, "release", { signal });
      // "offline" fails as cargo does in a guest without a resolver.
      const offline = "error: failed to download from `https://static.crates.io/crates/libc/libc-0.2.0.crate`\n\nCaused by:\n  Unknown host: static.crates.io\n";
      return { exitCode: args[0] === "fail" ? 7 : args[0] === "offline" ? 101 : 0,
        ...(backend === "native-vm" && { backend: nativeBackend }),
        stdout: args[0] === "output" ? "guest first\n\nguest last" : "guest fixture",
        stderr: args[0] === "output" ? "guest diagnostic\ncontinued\n" : args[0] === "offline" ? offline : "",
        placement: { mode: "local", guest: { onlineCpus: 1, online: "0", linuxMemTotalMiB: 48 } },
        timing: { bootMs: 1, execMs: 2, stopMs: 3 } };
    },
  });
  const starts = new EventEmitter();
  const peers = new PeerSessions({ key, localLinks: [], provider: id, admit: async () => true,
    handle(session, frame, body, signal) {
      if (frame.operation === 24 && frame.handle === 0) starts.emit("start", session);
      return server.handlePeer(session, frame, body, signal);
    } });
  server.on("upgrade", (request, socket, head) => { void peers.accept(request, socket, head); });
  const close = async () => {
    if (!server.listening) return;
    peers.close();
    server.cancelJobs();
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  };
  t.after(close);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  address = { id, url: `https://127.0.0.1:${server.address().port}` };
  return { address, server, close, runs, starts, release: () => gate.emit("release") };
}

async function enrollment(t, seedOptions) {
  const dir = await directory(t);
  // The seed's home is this directory, so an installed CLI pointed at it holds the seed's TLS key.
  const seedKey = await providerIdentity(dir);
  const authority = await MemberStore.open(join(dir, "authority.json"), seedKey.id, "fixture");
  const seed = await provider(t, "seed", seedKey, { work: dir }, (token, scope) => authority.verify(token, seedKey.id, scope),
    authority, undefined, seedOptions);
  const reader = membershipClient({ fabricName: "fixture", seed: seed.address, access: authority.self }, direct);
  readerKeys.set(reader, seedKey);

  async function member(name, scopes, workspaces = {}, options) {
    const key = await providerIdentity(join(dir, name));
    const localScopes = await LocalMemberScopes.open(join(dir, name, "local-scopes.json"));
    let client;
    const peer = await provider(t, name, key, workspaces, (token, scope) => {
      if (!token) throw new MembershipError(401, "A grant is required");
      return client.check(token, scope).catch(error => { throw new MembershipError(error.status ?? 503, "Authority refused grant"); });
    }, undefined, localScopes, options);
    const invite = { seed: seed.address, fabricName: "fixture", code: await authority.invite(scopes) };
    const access = await redeemInvite(invite, seed.address, peer.address, name, key);
    client = membershipClient(access, direct, key);
    return { client, peer, key, invite, access, localScopes };
  }
  return { dir, seed, seedKey, authority, reader, member };
}

function request(target, path, token, method = "GET", body, key) {
  return pinnedRequest(target, path, {
    method, headers: { ...auth(token), ...(body && { "content-type": "application/json" }) },
    ...(body && { body: JSON.stringify(body) }),
  }, key);
}

const readerKeys = new WeakMap();

/** A job client holding `key`, closed with the test. */
function jobs(t, key) {
  const client = new PeerJobClient({ key });
  t.after(() => client.close());
  return client;
}

/**
 * Submit a job on a peer session holding `key`. Resolves at admission with status 200 and the job's `ended`
 * promise, or with the refusal.
 */
function submit(client, address, grant, job, { kind = job.isolation === "process" ? "workspace" : "guest" } = {}) {
  const controller = new AbortController();
  const admitted = Promise.withResolvers();
  const ended = client.submit(address, { kind, id: randomUUID(), grant, job, mountGrants: [] },
    { signal: controller.signal, settle: true, onEvent() {}, onAdmitted: () => admitted.resolve() });
  return Promise.race([admitted.promise.then(() => ({ status: 200, ended: ended.then(result => result.outcome), cancel: () => controller.abort() })),
    ended.then(result => ({ status: result.refused?.status ?? 0, refusal: result.refused, result }))]);
}

async function outcome(response, status) {
  assert.equal(response.statusCode, status);
  return (await readMembershipBody(response, 65536)).toString();
}

test("provider identity is one owner-only SPKI across concurrent provisioning and reload", async t => {
  const dir = await directory(t);
  const [first, ...others] = await Promise.all(Array.from({ length: 8 }, () => providerIdentity(dir)));
  const pem = await readFile(join(dir, "identity.pem"));
  const spki = new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" });
  assert.equal(first.id, `SHA256:${createHash("sha256").update(spki).digest("hex")}`);
  for (const identity of [...others, await providerIdentity(dir)]) assert.deepEqual(identity, first);
  assert.equal((await stat(join(dir, "identity.pem"))).mode & 0o777, 0o600);
});

test("a wrong TLS identity aborts before sending any HTTP request", async t => {
  const { seed, dir } = await enrollment(t);
  const other = await providerIdentity(join(dir, "other"));
  let received = 0;
  seed.server.on("request", () => received++);
  await assert.rejects(pinnedRequest({ ...seed.address, id: other.id }, "/v1/membership/providers", {
    headers: auth("local fixture secret"),
  }), /TLS identity.*does not match/);
  assert.equal(received, 0);
});

test("a recovered seed keeps serving fresh membership when discovery goes offline", async t => {
  const { seed, authority, member } = await enrollment(t);
  const { seed: other } = await enrollment(t);
  const stale = { ...seed.address, url: other.address.url };
  const saved = { fabricName: "fixture", seed: stale, access: authority.self };
  let requests = 0;
  other.server.on("request", () => requests++);
  let online = true;
  const locate = address => locateSeed(address, "127.0.0.1", async (_network, peers) =>
    online && peers?.has("127.0.0.1") ? [other.address, stale, seed.address] : []);
  const client = membershipClient(saved, locate);
  const expected = { ...seed.address, name: "seed" };
  assert.deepEqual(await client.providers(), [expected]);
  online = false;
  const beta = await member("beta", ["guest-jobs"]);
  assert.deepEqual(await client.providers(), [expected, { ...beta.peer.address, name: "beta" }]);
  assert.equal(requests, 0);
  assert.equal(client.seedAddress().url, seed.address.url);
  assert.equal(saved.seed.url, other.address.url);
  let connected = false;
  other.server.once("connection", () => { connected = true; });
  const spoofed = membershipClient({ ...saved, seed: { ...stale, url: "https://127.0.0.1:1" } }, async () => stale);
  await assert.rejects(spoofed.providers(), /TLS identity/);
  assert.equal(connected, true);
  assert.equal(requests, 0);
  assert.equal(spoofed.seedAddress().url, "https://127.0.0.1:1");
});

test("a lost registration response never replays the request at either address", async t => {
  const { seedKey, authority, seed: replacement } = await enrollment(t);
  let requests = 0, replays = 0;
  replacement.server.on("request", () => replays++);
  const server = createHttpsServer(seedKey, request => { requests++; request.socket.destroy(); });
  t.after(() => server[Symbol.asyncDispose]());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const seed = { id: seedKey.id, url: `https://127.0.0.1:${server.address().port}` };
  let searches = 0;
  const client = membershipClient({ fabricName: "fixture", seed, access: authority.self }, async () => {
    searches++;
    return replacement.address;
  });
  await assert.rejects(client.register(seed.url), PinnedRequestDispatched);
  assert.equal(requests, 1);
  assert.equal(searches, 0);
  assert.equal(replays, 0);
});

test("a shared link keeps the pin, falls back before dispatch, and never replays a sent request", async t => {
  const dir = await directory(t);
  const key = await providerIdentity(join(dir, "right"));
  const wrong = await providerIdentity(join(dir, "wrong"));
  const context = createSecureContext(key);
  const received = [];
  const server = createHttpsServer({ ...key, SNICallback: (_name, reply) => reply(null, context) }, (request, response) => {
    received.push(request.headers.host);
    if (request.url === "/lost") request.socket.destroy();
    else response.end("ok");
  });
  t.after(() => server[Symbol.asyncDispose]());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  // The numbered loopback origin uses the default TLS context. The named origin uses SNI.
  const target = { id: key.id, url: `https://localhost:${port}`, links: [{ url: `https://127.0.0.1:${port}`, mbps: 200_000, prefix: 8 }] };
  const post = (path, address = target) => pinnedRequest(address, path, { method: "POST", body: "fixture" });
  assert.equal(await outcome(await post("/ok"), 200), "ok");
  await assert.rejects(post("/lost"));
  assert.deepEqual(received, [`127.0.0.1:${port}`, `127.0.0.1:${port}`]);

  server.setSecureContext(wrong);
  assert.equal(await outcome(await post("/fallback", { ...target }), 200), "ok");
  assert.deepEqual(received, [`127.0.0.1:${port}`, `127.0.0.1:${port}`, `localhost:${port}`]);
});

test("declared transports survive membership persistence and appear in every snapshot", async t => {
  const { dir, seed, seedKey, authority, member, reader } = await enrollment(t);
  const beta = await member("beta", ["guest-jobs"]);
  const host = new URL(beta.peer.address.url);
  const links = [{ url: `https://10.203.12.1:${host.port}`, mbps: 200_000, prefix: 30 }];
  const address = { ...beta.peer.address, links };
  const invite = { ...beta.invite, code: await authority.invite(["guest-jobs"]) };
  const joined = await redeemInvite(invite, seed.address, address, "beta", beta.key);
  const client = membershipClient(joined, direct, beta.key);
  const persisted = await MemberStore.open(join(dir, "authority.json"), seedKey.id, "fixture");
  // The seed lists each provider with the name it enrolled under, its own included.
  const named = (location, name) => ({ ...location, name });
  assert.deepEqual(persisted.providers(), [named(address, "beta")]);
  assert.deepEqual(await reader.providers(), [named(seed.address, "seed"), named(address, "beta")]);
  const snapshot = await request(seed.address, "/v1/membership/providers", authority.self.credential);
  assert.deepEqual(membershipWire.snapshot(await readMembershipBody(snapshot, 65536)).providers, [named(address, "beta")]);
  await client.register(beta.peer.address.url);
  assert.deepEqual(await reader.providers(), [named(seed.address, "seed"), named(beta.peer.address, "beta")]);
  await client.register(address.url, links);
  assert.deepEqual(await reader.providers(), [named(seed.address, "seed"), named(address, "beta")]);
});

test("peer job calls enforce grant scope, audience and owner and deny revoked grants on admission", async t => {
  const { seed, authority, member } = await enrollment(t);
  const beta = await member("beta", ["guest-jobs"]);
  const gamma = await member("gamma", ["guest-jobs", "workspace-commands"]);
  const asBeta = jobs(t, beta.key), asGamma = jobs(t, gamma.key);
  const guest = await beta.client.grant(seed.address.id, "guest-jobs");
  const peerGuest = await beta.client.grant(gamma.peer.address.id, "guest-jobs");
  const gammaGuest = await gamma.client.grant(seed.address.id, "guest-jobs");
  const workspace = await gamma.client.grant(seed.address.id, "workspace-commands");
  assert.equal(new Set([guest, peerGuest, gammaGuest, workspace]).size, 4);
  await assert.rejects(beta.client.grant(seed.address.id, "workspace-commands"), { status: 403 });
  await assert.rejects(redeemInvite(beta.invite, seed.address, beta.peer.address, "beta", beta.key), { status: 403 });
  assert.equal((await submit(asBeta, seed.address, guest, workspaceJob)).status, 401);
  // A seed-issued workspace grant is bound to the member's TLS key, like a destination's: a copied token is not enough.
  assert.equal((await submit(asBeta, seed.address, workspace, workspaceJob)).status, 403);
  const done = await submit(asGamma, seed.address, workspace, workspaceJob);
  assert.equal(done.status, 200);
  assert.deepEqual([(await done.ended).status, (await done.ended).exitCode], ["done", 0]);
  // gamma admits its own TLS key, but a grant addressed to the seed does not verify at gamma.
  assert.equal((await submit(asGamma, gamma.peer.address, workspace, workspaceJob)).status, 401);
  assert.equal((await submit(asGamma, seed.address, workspace, guestJob("fixture"))).status, 401);
  assert.equal((await submit(asBeta, seed.address, peerGuest, guestJob("fixture"))).status, 401);
  assert.equal((await submit(asBeta, seed.address, beta.access.access.credential, guestJob("fixture"))).status, 401);
  assert.equal((await submit(asGamma, seed.address, guest, guestJob("fixture"))).status, 403, "a guest grant belongs to its member");
  const peerRun = await submit(asBeta, gamma.peer.address, peerGuest, guestJob("fixture"));
  assert.equal((await peerRun.ended).stdout, "guest fixture");
  assert.equal((await submit(asBeta, seed.address, guest, workspaceJob, { kind: "guest" })).status, 400);

  const active = await submit(asBeta, seed.address, guest, guestJob("wait"));
  assert.equal(active.status, 200);
  assert.equal(seed.server.active.size, 1);
  active.cancel();
  assert.equal((await active.ended).status, "lost");
  assert.equal(seed.server.active.size, 0);

  const previous = await submit(asBeta, gamma.peer.address, peerGuest, guestJob("wait"));
  assert.equal(previous.status, 200);
  assert.equal(await authority.revoke(beta.key.id), true);
  assert.equal((await submit(asBeta, gamma.peer.address, peerGuest, guestJob("fixture"))).status, 401);
  assert.equal((await submit(asBeta, seed.address, guest, guestJob("fixture"))).status, 401);
  await assert.rejects(beta.client.grant(seed.address.id, "guest-jobs"), { status: 401 });
  // Another member's session cannot name the job: a cancel on the same stream number reaches nothing.
  const intruder = await asGamma.sessions.connect(gamma.peer.address, AbortSignal.timeout(5000));
  await intruder.frames.exchange({ operation: 24, stream: 1, handle: 1 }, AbortSignal.timeout(5000));
  assert.equal(gamma.peer.server.active.size, 1);
  previous.cancel();
  assert.equal((await previous.ended).status, "lost");
  const gammaRun = await submit(asGamma, seed.address, gammaGuest, guestJob("fixture"));
  assert.equal((await gammaRun.ended).stdout, "guest fixture");
});

test("joined providers reuse pinned TLS for grant checks and membership reads and still see revocation", async t => {
  const { seed, authority, member } = await enrollment(t);
  const destination = await member("destination", ["guest-jobs"]);
  const caller = await member("caller", ["guest-jobs"]);
  const token = await caller.client.grant(destination.key.id, "guest-jobs");
  const ownToken = await destination.client.grant(destination.key.id, "guest-jobs");
  const sockets = [];
  const membershipSockets = [];
  seed.server.on("request", request => {
    if (request.url === "/v1/membership/check") sockets.push(request.socket);
    if (request.url === "/v1/membership/providers") membershipSockets.push(request.socket);
  });
  const check = () => destination.client.check(token, "guest-jobs");
  assert.deepEqual(await Promise.all(Array.from({ length: 20 }, check)), Array(20).fill(caller.key.id));
  assert.equal(sockets.length, 20);
  assert.equal(new Set(sockets).size, 1);
  assert.ok((await destination.client.providers()).some(provider => provider.id === caller.key.id));
  assert.equal(membershipSockets[0], sockets[0]);

  const closed = once(sockets[0], "close");
  sockets[0].end();
  await closed;
  assert.equal(await check(), caller.key.id);
  assert.notEqual(sockets[20], sockets[0]);
  assert.equal(await authority.revoke(caller.key.id), true);
  await Promise.all([
    assert.rejects(check(), { status: 401 }),
    destination.client.check(ownToken, "guest-jobs").then(id => assert.equal(id, destination.key.id)),
  ]);
  assert.equal(sockets[21], sockets[20]);
  assert.ok(!(await destination.client.providers()).some(provider => provider.id === caller.key.id));
  assert.equal(membershipSockets[1], sockets[20]);
});

test("an admitted guest job can be cancelled at a joined provider while the seed is down", async t => {
  const { seed, member } = await enrollment(t);
  const destination = await member("destination", ["guest-jobs"]);
  const caller = await member("caller", ["guest-jobs"]);
  const asCaller = jobs(t, caller.key);
  const token = await caller.client.grant(destination.key.id, "guest-jobs");
  const active = await submit(asCaller, destination.peer.address, token, guestJob("wait"));
  assert.equal(active.status, 200);
  await seed.close();
  assert.equal((await submit(asCaller, destination.peer.address, token, guestJob("fixture"))).status, 503);
  active.cancel();
  assert.equal((await active.ended).status, "lost");
  assert.equal(destination.peer.server.active.size, 0);
});

test("an admitted workspace job is cancelled by its own session while the seed is down", async t => {
  const { dir, seed, member } = await enrollment(t);
  const destination = await member("destination", ["guest-jobs"], { work: dir });
  const caller = await member("caller", ["guest-jobs"]);
  await destination.localScopes.setWorkspaceAccess(caller.key.id, true);
  const token = await caller.client.grant(destination.key.id, "workspace-commands");
  const active = await submit(jobs(t, caller.key), destination.peer.address, token, { ...workspaceJob, command: "/bin/sleep", args: ["30"] });
  assert.equal(active.status, 200);
  await seed.close();
  active.cancel();
  const ended = await active.ended;
  assert.deepEqual([ended.status, ended.signal], ["killed", "SIGTERM"]);
  assert.equal(destination.peer.server.active.size, 0);
});

test("a seed workspace invite does not authorize workspace commands on a joined provider", async t => {
  const { dir, member } = await enrollment(t);
  const destination = await member("destination", ["guest-jobs"], { work: dir });
  const caller = await member("caller", ["guest-jobs", "workspace-commands"]);
  const token = await caller.client.grant(destination.key.id, "workspace-commands");
  assert.equal((await submit(jobs(t, caller.key), destination.peer.address, token, workspaceJob)).status, 403);
});

test("joined workspace admission requires local approval and the approved member's TLS key", async t => {
  const { seed, dir, member } = await enrollment(t);
  const destination = await member("destination", ["guest-jobs"], { work: dir });
  const caller = await member("caller", ["guest-jobs"]);
  const other = await member("other", ["guest-jobs"]);
  const asCaller = jobs(t, caller.key);
  const token = await caller.client.grant(destination.key.id, "workspace-commands");
  await outcome(await request(seed.address, "/v1/membership/grants", caller.access.access.credential, "POST",
    { audience: destination.key.id, scope: "workspace-commands" }), 403);
  assert.equal((await submit(asCaller, destination.peer.address, token, workspaceJob)).status, 403);
  assert.equal(await destination.localScopes.setWorkspaceAccess(caller.key.id, true), true);
  assert.equal(await destination.localScopes.setWorkspaceAccess(other.key.id, true), true);
  assert.equal((await submit(jobs(t, other.key), destination.peer.address, token, workspaceJob)).status, 403);
  const done = await submit(asCaller, destination.peer.address, token, workspaceJob);
  assert.deepEqual([(await done.ended).status, (await done.ended).exitCode], ["done", 0]);
  assert.equal(await destination.localScopes.setWorkspaceAccess(caller.key.id, false), true);
  assert.equal((await submit(asCaller, destination.peer.address, token, workspaceJob)).status, 403);
});

test("a joined provider admits its own workspace commands without a local approval while it is a member", async t => {
  const { dir, authority, member } = await enrollment(t);
  const destination = await member("destination", ["guest-jobs"], { work: dir });
  const own = jobs(t, destination.key);
  const token = await destination.client.grant(destination.key.id, "workspace-commands");
  assert.equal(destination.localScopes.allows(destination.key.id, "workspace-commands"), false);
  const done = await submit(own, destination.peer.address, token, workspaceJob);
  assert.deepEqual([(await done.ended).status, (await done.ended).exitCode], ["done", 0]);
  assert.equal(await authority.revoke(destination.key.id), true);
  assert.equal((await submit(own, destination.peer.address, token, workspaceJob)).status, 401);
});

test("a discovery timeout clears on refusal, recovery or removal", async t => {
  const { reader } = await enrollment(t);
  let failure = new DOMException("probe deadline", "TimeoutError");
  let enrolled = true;
  const registry = new ProviderRegistry({ client: { ...reader,
    providers: () => enrolled ? reader.providers() : Promise.resolve([]),
    grant(...args) {
      if (failure) throw failure;
      return reader.grant(...args);
    },
  } });
  const timeout = async () => { await registry.refresh(); return registry.discoveryTimedOut; };
  assert.equal(await timeout(), true);
  failure = new Error("permission denied");
  assert.equal(await timeout(), false);
  failure = new Error("request stopped", { cause: new DOMException("probe deadline", "TimeoutError") });
  assert.equal(await timeout(), true);
  failure = undefined;
  assert.equal(await timeout(), false);
  assert.equal(registry.list()[0].state, "ready");
  failure = new DOMException("probe deadline", "TimeoutError");
  assert.equal(await timeout(), true);
  enrolled = false;
  assert.equal(await timeout(), false);
});

test("registry adds late peers and retains unreachable owners and conflicts", async t => {
  const { dir, seed, authority, reader, member } = await enrollment(t);
  const registry = new ProviderRegistry({ client: reader });
  await registry.refresh();
  assert.deepEqual(registry.list().map(view => view.state), ["ready"]);
  const beta = await member("beta", ["guest-jobs"], { beta: dir });
  await registry.refresh();
  assert.equal(registry.owners().get("beta")?.owner, beta.key.id);
  const stop = new AbortController();
  const watch = registry.watch(stop.signal)[Symbol.asyncIterator]();
  assert.equal((await watch.next()).value.state, "ready");
  assert.equal((await watch.next()).value.state, "ready");
  const update = watch.next();
  await beta.peer.close();
  const gamma = await member("gamma", ["guest-jobs"], { beta: dir });
  await registry.refresh();
  assert.equal((await update).done, false);
  stop.abort();
  await watch.return();
  const lost = registry.list().find(view => view.id === beta.key.id);
  assert.deepEqual(lost.workspaces, ["beta"]);
  assert.equal(lost.state, "unreachable");
  assert.equal(registry.target(beta.key.id), undefined);
  assert.equal(registry.owners().get("beta")?.error.kind, "ambiguous-owner");
  assert.equal(registry.target(gamma.key.id)?.id, gamma.key.id, JSON.stringify(registry.list()));
  assert.equal(await authority.revoke(gamma.key.id), true);
});

test("a member that stopped answering delays a refresh once, then is probed without being waited for", { timeout: 10_000 }, async t => {
  const { dir, seed, reader, member } = await enrollment(t);
  const beta = await member("beta", ["guest-jobs"], { beta: dir });
  // Hold each grant until the test explicitly lets the probe fail.
  const blocked = () => ({ entered: Promise.withResolvers(), release: Promise.withResolvers() });
  let gate;
  let probes = 0;
  let seedFailure;
  const client = { ...reader, async grant(audience, scope, signal) {
    if (audience === seed.address.id && scope === "discovery" && seedFailure) throw new Error(seedFailure);
    if (audience === beta.key.id && scope === "discovery" && gate) {
      probes++;
      gate.entered.resolve();
      await gate.release.promise;
      throw new Error("connect EHOSTUNREACH");
    }
    return reader.grant(audience, scope, signal);
  } };
  const registry = new ProviderRegistry({ client });
  const state = id => registry.list().find(view => (view.state === "ready" ? view.capabilities.id : view.id) === id)?.state;
  await registry.refresh({ waitForUnreachable: false });
  assert.deepEqual([state(seed.address.id), state(beta.key.id)], ["ready", "ready"]);

  const views = registry.watch(t.signal)[Symbol.asyncIterator]();
  t.after(() => views.return());
  const untilView = async matches => {
    for (;;) {
      const next = await views.next();
      assert.equal(next.done, false, "the expected provider view must arrive");
      if (matches(next.value)) return;
    }
  };
  const untilSeedFailure = () => untilView(view => view.state === "unreachable" && view.id === seed.address.id && view.why === seedFailure);
  const track = promise => {
    let finished = false;
    void promise.then(() => { finished = true; }, () => { finished = true; });
    return () => finished;
  };
  gate = blocked();
  t.after(() => gate?.release.resolve());
  seedFailure = "first seed probe";
  const first = registry.refresh({ waitForUnreachable: false });
  const firstFinished = track(first);
  await gate.entered.promise;
  await untilSeedFailure();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(firstFinished(), false, "the first refresh still waits for the previously reachable member");
  gate.release.resolve();
  await first;
  assert.equal(state(beta.key.id), "unreachable");

  seedFailure = undefined;
  gate = blocked();
  await registry.refresh({ waitForUnreachable: false });
  await untilView(view => view.state === "ready" && view.capabilities.id === seed.address.id);
  await registry.refresh({ waitForUnreachable: false });
  assert.equal(state(seed.address.id), "ready");
  assert.equal(probes, 2, "the unanswered probe is joined, not repeated");

  seedFailure = "plain refresh seed probe";
  const all = registry.refresh();
  const allFinished = track(all);
  await untilSeedFailure();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(allFinished(), false, "a plain refresh waits for the in-flight unreachable probe");
  gate.release.resolve();
  await all;
  gate = undefined;
  seedFailure = undefined;
  await registry.refresh({ waitForUnreachable: false });
  await untilView(view => view.state === "ready" && view.capabilities.id === beta.key.id);
});

test("discovered workspace routes to one owner, refuses missing approval and never chooses between claimants", async t => {
  const { dir, seed, seedKey, reader, member } = await enrollment(t);
  const beta = await member("beta", ["guest-jobs"], { build: dir });
  const registry = new ProviderRegistry({ client: reader });
  const session = discoveredWorkspace({ registry, client: reader, identity: seedKey });
  await registry.refresh();
  await assert.rejects(session.run("/tmp", "pwd", []), /belongs to no workspace/);
  await assert.rejects(session.run("/workspace/build", "pwd", []), error => {
    assert.match(error.message, /beta \(SHA256:/);
    assert.ok(error.message.includes(`fabric approve ${seed.address.id} --workspace-commands`));
    return true;
  });
  await beta.localScopes.setWorkspaceAccess(seed.address.id, true);
  const events = [];
  const result = await session.run("/workspace/build", "/bin/sh", ["-c", "printf 'build output'; exit 17"], {
    onEvent: event => events.push(event),
  });
  assert.equal(result.status, "done");
  assert.equal(result.exitCode, 17);
  assert.equal(result.receipt.provider.id, beta.key.id);
  assert.equal(result.receipt.cwd, "/workspace/build");
  assert.equal(result.receipt.backend.kind, "process");
  assert.deepEqual(events.map(event => event.type), ["accepted", "output", "stopped"]);
  assert.equal(Buffer.from(events[1].data).toString(), "build output");

  await member("gamma", ["guest-jobs"], { build: dir });
  await registry.refresh();
  await assert.rejects(session.run("/workspace/build", "pwd", []), /claimed by beta .*gamma .*without --workspace build=DIR/);
});

test("membership documents reject duplicate keys, malformed bytes, unknown fields and unchecked values", () => {
  const text = value => Buffer.from(JSON.stringify(value));
  const valid = { id: `SHA256:${"0".repeat(64)}`, url: "https://127.0.0.1:1234" };
  assert.deepEqual(membershipWire.address(text(valid)), valid);
  assert.throws(() => membershipWire.address(text({ ...valid, url: "http://127.0.0.1:1234" })), /url/);
  assert.throws(() => membershipWire.address(text({ ...valid, scope: "discovery" })), /scope/);
  assert.throws(() => membershipWire.address(Buffer.from(`{"id":"x","id":"${valid.id}","url":"${valid.url}"}`)), /JSON/);
  assert.throws(() => membershipWire.address(Buffer.from([0xff])));
  assert.throws(() => membershipWire.inviteRequest(text({ scopes: ["guest-jobs", "admin"] })), /scope/);
  assert.throws(() => membershipWire.inviteRequest(text({ scopes: ["guest-jobs", "guest-jobs"] })), /scopes/);
});

test("a fleet host sample needs an audience-bound discovery grant and carries a distinct host identity field", async t => {
  const { seed, reader, member } = await enrollment(t);
  const beta = await member("beta", ["guest-jobs"]);
  const grant = await reader.grant(seed.address.id, "discovery");
  await outcome(await request(beta.peer.address, "/v1/membership/host", grant), 401);
  const batch = pool(reader);
  await batch.registry.refresh();
  const seedHost = await batch.sampleHost(seed.address.id);
  const betaHost = await batch.sampleHost(beta.key.id);
  assert.notEqual(seed.address.id, beta.key.id);
  assert.deepEqual(seedHost, betaHost);
  assert.equal(seedHost.identity.id, "a".repeat(64));
});

const guest = (command = "fixture", provider, resources = {}) => ({ isolation: "guest", command,
  where: provider ? { kind: "provider", id: provider } : { kind: "any" }, ...resources });

function pool(reader) {
  return new EnrolledProviderPool(new ProviderRegistry({ client: reader }), reader, readerKeys.get(reader));
}

const fleetRoot = digit => ({ sha256: digit.repeat(64), archiveBytes: 1, imageBytes: 4096 });
const rootArchive = () => Readable.from([Buffer.from("x")]);

function rootStorage(cached = [], prepare = () => {}) {
  const images = new Set(cached.map(root => root.sha256));
  return {
    offer: () => ({ cached: [...images], stagingBytes: 65_536 }),
    pinnedMiB: () => 0,
    has: sha256 => images.has(sha256),
    acquire: sha256 => images.has(sha256) ? { image: sha256, receipt: { sha256, cache: "hit" }, async [Symbol.asyncDispose]() {} } : undefined,
    async stage(request, root, id, _member, _signal, receive) {
      const refusal = await prepare(root, id, request);
      if (refusal) return refusal;
      receive();
      const chunks = await Array.fromAsync(request);
      assert.deepEqual(Buffer.concat(chunks), Buffer.from("x"));
      images.add(root.sha256);
      return { transferMs: 0, buildMs: 0 };
    },
  };
}

test("a queue deadline during root staging names the provider without a refusal or guest dispatch", async t => {
  const release = Promise.withResolvers();
  const roots = rootStorage([], () => release.promise);
  const { seed, reader } = await enrollment(t, { roots });
  const events = [];
  try {
    const [job] = await pool(reader).schedule([guest("fixture", seed.address.id, { root: fleetRoot("1"), memoryMiB: 128 })],
      { signal: t.signal, rootArchive, deadlineMs: 1500, onEvent: (_, event) => events.push(event.type) });
    assert.equal(job.outcome.status, "queued");
    assert.equal(job.outcome.reason[0].provider, seed.address.id);
    assert.match(job.outcome.reason[0].why, /deadline elapsed during root preparation/);
    assert.deepEqual(job.refusals, []);
    assert.deepEqual(events, []);
  } finally {
    release.resolve("staging ended");
  }
});

test("fleet root preparation leaves cached and independent jobs eligible", async t => {
  const [first, movable, cached, next] = ["1", "2", "3", "4"].map(fleetRoot);
  const preparing = Promise.withResolvers();
  const releasePreparation = Promise.withResolvers();
  const duplicate = Promise.withResolvers();
  const running = Promise.withResolvers();
  let staging = true;
  const roots = rootStorage([cached], async root => {
    if (root.sha256 === first.sha256) {
      preparing.resolve();
      await releasePreparation.promise;
      staging = false;
    } else if (staging) {
      await preparing.promise;
      duplicate.resolve(root.sha256);
      return "Another root is already being staged";
    } else if (root.sha256 === next.sha256) {
      await running.promise;
    }
  });
  const { seed, reader, member } = await enrollment(t, { roots });
  const beta = await member("beta", ["guest-jobs"], {}, { roots: rootStorage(), cpus: 2 });
  const stop = new AbortController();
  const settled = Array.from({ length: 5 }, () => Promise.withResolvers());
  const pinned = seed.address.id;
  const batch = pool(reader).schedule([
    guest("hold", pinned, { root: first, memoryMiB: 128 }),
    guest("fixture", undefined, { root: movable, memoryMiB: 128 }),
    guest("fixture", pinned, { root: cached, memoryMiB: 128 }),
    guest("fixture", pinned, { memoryMiB: 64 }),
    guest("fixture", pinned, { root: next, memoryMiB: 128 }),
  ], {
    signal: stop.signal, rootArchive,
    onEvent(index, event) { if (index === 0 && event.type === "accepted") running.resolve(); },
    onSettled(job) { settled[job.index].resolve(job); },
  });
  const whileHeld = work => Promise.race([
    work,
    duplicate.promise.then(sha256 => assert.fail(`Seed received another cold preparation while its first was held: ${sha256}`)),
    batch.then(() => assert.fail("The batch settled before the held guest was released")),
  ]);
  try {
    await whileHeld(preparing.promise);
    const independent = await whileHeld(Promise.all([1, 2, 3].map(index => settled[index].promise)));
    assert.deepEqual(independent.map(job => [job.provider?.id, job.outcome.status]),
      [[beta.key.id, "done"], [pinned, "done"], [pinned, "done"]]);
    assert.deepEqual(independent.map(job => job.refusals), [[], [], []]);
    assert.equal(independent[1].outcome.receipt.root.sha256, cached.sha256);
    releasePreparation.resolve();
    const later = await whileHeld(settled[4].promise);
    assert.equal(later.outcome.status, "done", JSON.stringify(later.outcome));
    assert.equal(later.outcome.receipt.root.sha256, next.sha256);
    assert.deepEqual(later.refusals, []);
    seed.release();
    const [held] = await batch;
    assert.equal(held.outcome.status, "done", JSON.stringify(held.outcome));
    assert.deepEqual(held.refusals, []);
  } finally {
    stop.abort();
    preparing.resolve();
    releasePreparation.resolve();
    running.resolve();
    await batch.catch(() => {});
  }
});

for (const busy of [true, false]) {
  test(`fleet releases root preparation after a ${busy ? "busy refusal" : "failed request"}`, async t => {
    const [first, next] = ["1", "2"].map(fleetRoot);
    const attempts = [];
    const roots = rootStorage([], (root, id, request) => {
      const previous = attempts.some(attempt => attempt.root === root.sha256);
      attempts.push({ root: root.sha256, id });
      if (root.sha256 !== first.sha256 || previous) return;
      if (busy) return "Another root is already being staged";
      request.socket.destroy();
      throw new Error("Root upload connection closed");
    });
    const { seed, reader } = await enrollment(t, { roots });
    const results = await pool(reader).schedule([first, next].map(root => guest("fixture", seed.address.id, { root, memoryMiB: 128 })),
      { signal: t.signal, rootArchive });
    assert.deepEqual(results.map(job => job.outcome.status), [busy ? "done" : "refused", "done"]);
    assert.equal(results[1].outcome.receipt.root.sha256, next.sha256);
    assert.deepEqual(results[1].refusals, []);
    const firstAttempts = attempts.filter(attempt => attempt.root === first.sha256);
    assert.equal(firstAttempts.length, busy ? 2 : 1);
    if (busy) {
      assert.equal(firstAttempts[1].id, firstAttempts[0].id);
      assert.deepEqual(results[0].refusals.map(refusal => refusal.state), ["root staging"]);
    }
  });
}

test("fleet placement uses slots, cores, aggregate memory, per-guest limits and pinning", () => {
  const make = (id, freeSlots, freeCores, freeMemoryMiB, maxGuestMemoryMiB = 2048) => ({ state: "ready",
    capabilities: { id, limits: { cores: 16, maxGuestMemoryMiB }, backends: [{ kind: "wasm" }] },
    offer: { provider: id, freeSlots, freeCores, freeMemoryMiB } });
  const large = make("large", 3, 8, 2048);
  const small = make("small", 2, 4, 256, 128);
  const views = [small, large, make("cores", 9, 1, 8192), make("memory", 9, 18, 63), make("slots", 0, 16, 8192)];
  const job = guest("fixture", undefined, { cpus: 2, memoryMiB: 128 });
  assert.equal(placeFleetJob(job, views).view, large);
  assert.equal(placeFleetJob(job, views, [{ provider: "large", cpus: 7, memoryMiB: 256 }]).view, small);
  assert.equal(placeFleetJob(guest("fixture", "small", { memoryMiB: 256 }), views), undefined);
  assert.equal(placeFleetJob(guest("fixture", "large"), views).view, large);
  assert.equal(placeFleetJob({ ...job, backend: "native-vm" }, views), undefined);
  const pressured = make("pressured", 8, 8, 1024);
  pressured.offer.freeGuestBudgetMiB = 8192;
  const big = guest("fixture", undefined, { cpus: 1, memoryMiB: 1990 });
  assert.equal(placeFleetJob(big, [pressured]), undefined);
  const budgeted = make("budgeted", 8, 8, 8192);
  budgeted.offer.freeGuestBudgetMiB = 8192;
  const pending = Array.from({ length: 3 }, () => ({ provider: "budgeted", cpus: 1, memoryMiB: 1990 }));
  assert.equal(placeFleetJob(big, [budgeted], pending)?.view, budgeted);
  assert.equal(placeFleetJob(big, [budgeted], [...pending, pending[0]]), undefined);
  const roomier = make("roomier", 8, 8, 2048);
  roomier.offer.freeGuestBudgetMiB = 8192;
  assert.equal(placeFleetJob(big, [pressured, roomier])?.view, roomier);
});

test("fleet sends direct guests only to an opted-in provider and explains a disabled pin", async t => {
  const { seed, reader, member } = await enrollment(t, { cpus: 2 });
  const beta = await member("beta", ["guest-jobs"], {}, { allowGuestNetwork: true });
  const fleet = pool(reader);
  let seedSubmissions = 0;
  seed.starts.on("start", () => { seedSubmissions++; });
  const network = { network: "direct" };
  const [enabled] = await fleet.schedule([guest("fixture", undefined, network)], { signal: t.signal });
  assert.equal(enabled.provider.id, beta.key.id);
  assert.equal(enabled.outcome.status, "done", JSON.stringify(enabled.outcome));
  assert.equal(enabled.outcome.receipt.network, "direct");
  assert.equal(seedSubmissions, 0);
  assert.deepEqual(beta.peer.runs, ["fixture"]);

  const [disabled] = await fleet.schedule([guest("fixture", seed.address.id, network)], { deadlineMs: 500, signal: t.signal });
  assert.equal(disabled.outcome.status, "queued", JSON.stringify(disabled.outcome));
  assert.match(disabled.outcome.reason.find(item => item.provider === seed.address.id).why, /--allow-guest-network/);
  assert.equal(seedSubmissions, 0);
});

test("fleet notifies a job that completes after a retry while an earlier job still runs", { timeout: 10_000 }, async t => {
  const { seed, reader, member } = await enrollment(t);
  const [occupied, refused, completed] = Array.from({ length: 3 }, () => Promise.withResolvers());
  const notifications = [];
  let attempts = 0;
  seed.starts.on("start", () => {
    if (++attempts === 2) refused.resolve();
  });
  const batch = pool(reader).schedule([guest("hold", seed.address.id), guest()], { signal: t.signal,
    onEvent(index, event) {
      if (index === 0 && event.type === "accepted") occupied.resolve();
    },
    onSettled(job) {
      notifications.push(job);
      if (job.index === 1) completed.resolve(job);
    },
  });
  let beta;
  try {
    await occupied.promise;
    await refused.promise;
    beta = await member("beta", ["guest-jobs"]);
    const early = await Promise.race([completed.promise, batch.then(() => assert.fail("The batch settled before the held guest was released"))]);
    assert.deepEqual(notifications, [early]);
    assert.equal(early.outcome.status, "done");
    assert.equal(seed.server.active.size, 1);
    assert.deepEqual(seed.runs, ["hold"]);
  } finally {
    seed.release();
  }
  const results = await batch;
  assert.deepEqual(results.map(job => [job.index, job.provider.name, job.outcome.status]), [[0, "seed", "done"], [1, "beta", "done"]]);
  assert.deepEqual(notifications, [results[1], results[0]]);
  assert.equal(results[1].outcome.receipt.provider.id, beta.key.id);
  assert.equal(results[1].outcome.receipt.backend.kind, "wasm");
  assert.ok(results[1].refusals.some(item => item.state === "refused" && item.provider === seed.address.id && /at a time/.test(item.why)));
  assert.deepEqual(beta.peer.runs, ["fixture"]);
});

test("a changing capacity refusal keeps only the latest reason and never replays an accepted job", async t => {
  const samples = [1056, 1064, 8192];
  const { seed, reader } = await enrollment(t, { readAvailableMemoryMiB: () => samples.shift() ?? 8192, staleGuestOffer: true });
  const [result] = await pool(reader).schedule([guest()]);
  assert.equal(result.outcome.status, "done");
  assert.deepEqual(seed.runs, ["fixture"]);
  assert.equal(result.refusals.length, 1);
  assert.match(result.refusals[0].why, /1064 MiB available host memory/);
});

test("local-socket fleet retries a confirmed low-memory refusal on a healthy provider", { timeout: 10_000 }, async t => {
  const { seed, reader, member } = await enrollment(t, { readAvailableMemoryMiB: () => 1056, staleGuestOffer: true });
  const beta = await member("beta", ["guest-jobs"]);
  const accepted = [];
  const results = await pool(reader).schedule([guest(), guest()], { deadlineMs: 4000,
    onEvent(index, event) { if (event.type === "accepted") accepted.push([index, event.provider]); },
  });
  assert.equal(seed.server.freeMemoryMiB(), 32);
  assert.deepEqual(seed.runs, []);
  assert.deepEqual(beta.peer.runs, ["fixture", "fixture"]);
  assert.deepEqual(results.map(run => [run.provider.id, run.outcome.status]), [[beta.key.id, "done"], [beta.key.id, "done"]]);
  assert.deepEqual(accepted.sort(([a], [b]) => a - b), [[0, beta.key.id], [1, beta.key.id]]);
  const refusals = results.flatMap(run => run.refusals);
  assert.ok(refusals.length > 0);
  for (const refusal of refusals) {
    assert.equal(refusal.provider, seed.address.id);
    assert.equal(refusal.state, "refused");
    assert.match(refusal.why, /1056 MiB available host memory, 1024 MiB floor/);
  }
  t.diagnostic(`local-socket: seed recorded ${refusals.length} confirmed refusal(s), executed 0 jobs; beta accepted and completed 2 jobs`);
});

test("queue deadline does not cancel an accepted guest", { timeout: 10_000 }, async t => {
  const { seed, reader } = await enrollment(t);
  const deadlineMs = 800;
  const started = performance.now();
  let timer;
  t.after(() => clearTimeout(timer));
  const [result] = await pool(reader).schedule([guest("hold")], {
    deadlineMs, onEvent(_index, event) {
      if (event.type !== "accepted") return;
      timer = setTimeout(() => seed.release(), Math.max(0, started + deadlineMs + 400 - performance.now()));
    },
  });
  assert.equal(result.outcome.status, "done", JSON.stringify(result.outcome));
  assert.ok(performance.now() - started >= deadlineMs + 300);
  assert.deepEqual(seed.runs, ["hold"]);
});

test("aborting a fleet schedule rejects with the caller's reason, stops the accepted guest and starts nothing else", { timeout: 10_000 }, async t => {
  const { seed, reader } = await enrollment(t);
  const stop = new AbortController();
  const accepted = Promise.withResolvers();
  const events = [];
  const notifications = [];
  const batch = pool(reader).schedule([guest("hold"), guest()], { deadlineMs: 5_000, signal: stop.signal,
    onSettled: job => { notifications.push(job); },
    onEvent(index, event) {
      events.push([index, event.type]);
      if (event.type === "accepted") accepted.resolve();
    },
  });
  await accepted.promise;
  const aborted = performance.now();
  stop.abort(new Error("caller stopped the batch"));
  await assert.rejects(batch, /caller stopped the batch/);
  assert.ok(performance.now() - aborted < 1_000, "the schedule kept running after its caller aborted");
  // Nothing releases the held guest: its slot returns because the provider saw the submission close.
  for (const deadline = performance.now() + 2_000; seed.server.active.size && performance.now() < deadline;) await delay(10);
  assert.equal(seed.server.active.size, 0);
  await delay(600);
  assert.deepEqual(seed.runs, ["hold"]);
  assert.deepEqual(events, [[0, "accepted"]]);
  assert.deepEqual(notifications, []);

  await assert.rejects(pool(reader).schedule([guest()], { signal: AbortSignal.abort(new Error("stopped before placement")) }), /stopped before placement/);
  assert.deepEqual(seed.runs, ["hold"]);
});

test("a job queued on a provider below its memory floor names live headroom as the reason", { timeout: 10_000 }, async t => {
  const { seed, reader } = await enrollment(t, { readAvailableMemoryMiB: () => 1000 });
  const [result] = await pool(reader).schedule([guest()], { deadlineMs: 500 });
  assert.equal(result.outcome.status, "queued");
  const reason = result.outcome.reason.find(item => item.name === "seed");
  assert.match(reason.why, /^0 MiB of live headroom above its memory floor for about \d+ MiB$/);
  assert.deepEqual(seed.runs, []);
});

for (const accepted of [false, true]) {
  test(`fleet reports ${accepted ? "lost" : "unknown"} when a provider leaves and does not replay the job`, { timeout: 10_000 }, async t => {
    const { seed, reader, member } = await enrollment(t);
    const beta = await member("beta", ["guest-jobs"]);
    const target = beta.key.id;
    let session;
    let attempts = 0;
    const notifications = [];
    const departing = Promise.withResolvers();
    beta.peer.starts.on("start", started => {
      attempts++;
      session = started;
      if (!accepted) departing.resolve();
    });
    const batch = pool(reader).schedule([guest("hold", target), guest("fixture", seed.address.id), guest("fixture", seed.address.id)], {
      deadlineMs: 4_000, onSettled: job => { notifications.push(job); }, onEvent(index, event) {
        if (accepted && index === 0 && event.type === "accepted") departing.resolve();
      },
    });
    await departing.promise;
    session.frames.close();
    await beta.peer.close();
    const results = await batch;
    assert.deepEqual(results.map(job => [job.index, job.outcome.status]), [[0, accepted ? "lost" : "unknown"], [1, "done"], [2, "done"]]);
    assert.deepEqual(notifications.sort((a, b) => a.index - b.index), results);
    assert.equal(results[0].outcome.provider, target);
    assert.match(results[0].outcome.reason, accepted ? /Peer stream \(admitted, guest boot unconfirmed\)/ : /Peer stream \(admission unconfirmed\)/);
    assert.equal(attempts, 1);
    assert.deepEqual(seed.runs, ["fixture", "fixture"]);
    assert.deepEqual(beta.peer.runs, accepted ? ["hold"] : []);
  });
}

for (const accepted of [false, true]) {
  test(`fleet does not replay a direct project guest after ${accepted ? "a lost run" : "an uncertain submission"}`, { timeout: 10_000 }, async t => {
    const { dir, seed, reader, member } = await enrollment(t, { allowGuestNetwork: true });
    const beta = await member("beta", ["guest-jobs"], {}, { allowGuestNetwork: true, cpus: 2 });
    const departing = Promise.withResolvers();
    let session;
    beta.peer.starts.on("start", started => {
      session = started;
      if (!accepted) departing.resolve();
    });
    const fleet = pool(reader);
    await using admission = await fleetAdmission(dir, await directory(t));
    await fleet.registry.refresh();
    const batch = fleet.schedule([guest("hold", undefined, { network: "direct" })], {
      signal: t.signal, admission,
      onEvent(_index, event) { if (accepted && event.type === "accepted") departing.resolve(); },
    });
    await departing.promise;
    session.frames.close();
    await beta.peer.close();
    const [run] = await batch;
    assert.equal(run.outcome.status, accepted ? "lost" : "unknown");
    assert.equal(run.outcome.provider, beta.key.id);
    assert.deepEqual(seed.runs, []);
    assert.deepEqual(beta.peer.runs, accepted ? ["hold"] : []);
  });
}

test("fleet queue deadline identifies only unplaced work and includes refusal and probe reasons", { timeout: 10_000 }, async t => {
  const { seed, reader, member } = await enrollment(t);
  const beta = await member("beta", ["guest-jobs"]);
  const fleet = pool(reader);
  await fleet.registry.refresh();
  await beta.peer.close();
  const results = await fleet.schedule([guest(), guest("fixture", seed.address.id, { memoryMiB: 4096 }), guest("fixture", beta.key.id)],
    { deadlineMs: 750 });
  assert.deepEqual(results.map(job => [job.index, job.outcome.status]), [[0, "done"], [1, "queued"], [2, "queued"]]);
  assert.ok(results[1].outcome.reason.some(item => item.name === "seed" && /64 MiB per guest/.test(item.why)));
  assert.ok(results[2].outcome.reason.some(item => item.name === "beta" && item.state === "unreachable" && item.why));
  assert.deepEqual(seed.runs, ["fixture"]);
});

test("an attempt that returns to the queue after expiry notifies before an accepted guest finishes", { timeout: 10_000 }, async t => {
  const { seed, seedKey, reader, member } = await enrollment(t);
  const beta = await member("beta", ["guest-jobs"]);
  const accepted = Promise.withResolvers();
  const grantRequested = Promise.withResolvers();
  const releaseGrant = Promise.withResolvers();
  const expired = Promise.withResolvers();
  const returned = Promise.withResolvers();
  const client = { ...reader, async grant(audience, scope, signal) {
    if (audience === beta.key.id && scope === "guest-jobs") {
      grantRequested.resolve();
      await releaseGrant.promise;
    }
    return reader.grant(audience, scope, signal);
  } };
  const fleet = new EnrolledProviderPool(new ProviderRegistry({ client }), client, seedKey);
  const deadlineMs = 60_000;
  const now = performance.now.bind(performance);
  let advance = 0;
  t.mock.method(performance, "now", () => now() + advance);
  const notifications = [];
  const batch = fleet.schedule([guest("hold", seed.address.id), guest("fixture", beta.key.id), guest("fixture", undefined, { cpus: 2 })], {
    signal: t.signal, deadlineMs,
    onEvent(index, event) {
      if (index === 0 && event.type === "accepted") accepted.resolve();
    },
    onSettled(job) {
      notifications.push(job);
      if (job.index === 1) returned.resolve();
      if (job.index === 2) expired.resolve();
    },
  });
  const premature = batch.then(() => assert.fail("The batch settled before the held guest was released"));
  try {
    await Promise.race([Promise.all([accepted.promise, grantRequested.promise]), premature]);
    advance = deadlineMs;
    await Promise.race([expired.promise, premature]);
    releaseGrant.resolve();
    await Promise.race([returned.promise, premature]);
    assert.deepEqual(notifications.map(job => [job.index, job.outcome.status]), [[2, "queued"], [1, "queued"]]);
    assert.deepEqual(beta.peer.runs, []);
    assert.equal(seed.server.active.size, 1);
  } finally {
    releaseGrant.resolve();
    seed.release();
  }
  const results = await batch;
  assert.deepEqual(notifications, [results[2], results[1], results[0]]);
});

// A stand-in for a running provider's control socket at home/control.sock.
async function enrolledControl(t, home, origin, access, onRequest = () => {}) {
  const socket = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/") {
      response.end(JSON.stringify({ self: { url: origin, id: access.self.id }, enrollment: { schema: 1, fabricName: "fixture", seed: access.seed, access: access.self } }));
    } else onRequest(request, response);
  });
  t.after(() => socket[Symbol.asyncDispose]());
  socket.listen(join(home, "control.sock"));
  await once(socket, "listening", { signal: t.signal });
}

test("environment startup refuses an incompatible pin or Span before publishing its workspace", {
  skip: unixSocketUnavailable,
}, async t => {
  const { dir, seed, authority, member } = await enrollment(t);
  await member("beta", ["guest-jobs"], {}, { allowGuestNetwork: true });
  const requests = [];
  await enrolledControl(t, dir, seed.address.url, { seed: seed.address, self: authority.self }, (request, response) => {
    requests.push(request.url);
    response.writeHead(404).end();
  });
  const pinned = entryPath(dir, "pinned");
  const single = await createEntry(pinned, "environment", { provider: "seed", network: "direct" }, t.signal);
  await assert.rejects(guestSession(dir, pinned, single, t.signal), /Direct networking needs provider approval for environment provider seed/);
  assert.equal(await interruptedSession(pinned, single), false);

  const spanned = entryPath(dir, "spanned");
  const span = await createEntry(spanned, "environment", { placement: "span", members: ["seed", "beta"], network: "direct" }, t.signal);
  await assert.rejects(guestSession(dir, spanned, span, t.signal), /Provider seed cannot admit spanned/);
  assert.equal(await interruptedSession(spanned, span), false);
  assert.deepEqual(requests, []);
});

async function installedFabric(t, home, origin, access, onRequest) {
  await enrolledControl(t, home, origin, access, onRequest);
  const fabric = fileURLToPath(new URL("../node_modules/.bin/fabric", import.meta.url));
  const options = { env: { ...process.env, FABRIC_HOME: home }, signal: t.signal };
  const execute = promisify(execFile);
  const call = (...args) => execute(process.execPath, [fabric, ...args], options)
    .then(result => ({ code: 0, ...result }), error => {
      if (typeof error.code !== "number") throw error;
      return { code: error.code, stdout: error.stdout, stderr: error.stderr };
    });
  /** Runs the CLI with `input` piped to its stdin, which is read to the end before the command needs it. */
  call.input = async (input, ...args) => {
    const child = spawn(process.execPath, [fabric, ...args], options);
    child.stdin.end(input);
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const [code] = await once(child, "close");
    return { code, stdout, stderr };
  };
  /** Runs the CLI with descriptor 3 open for --report-fd 3. */
  call.reports = async (...args) => {
    const child = spawn(process.execPath, [fabric, ...args], { ...options, stdio: ["ignore", "pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "", reports = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.stdio[3].on("data", chunk => { reports += chunk; });
    const [code] = await once(child, "close");
    return { code, stdout, stderr, reports };
  };
  /** Runs the CLI with its stdout reader already gone, as in fabric run ... | head -0. */
  call.closedStdout = async (...args) => {
    const child = spawn(process.execPath, [fabric, ...args], { ...options, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.destroy();
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    const [code] = await once(child, "close");
    return { code, stderr };
  };
  return call;
}

test("fleet scheduleMany notifies refusals and queue expiry while an accepted guest still runs", { skip: unixSocketUnavailable, timeout: 10_000 }, async t => {
  const { dir, seed, authority } = await enrollment(t);
  await enrolledControl(t, dir, seed.address.url, { seed: seed.address, self: authority.self });
  await using fleet = await openFleet({ home: dir, roots: false, signal: t.signal });
  const deadlineMs = 60_000;
  const now = performance.now.bind(performance);
  let advance = 0;
  t.mock.method(performance, "now", () => now() + advance);
  const expired = Promise.withResolvers();
  const notifications = [];
  const batch = fleet.scheduleMany([
    { command: ["hold"], size: {} },
    { command: ["fixture"], size: {}, mounts: [{ export: "missing", at: "/out", mode: "rw" }] },
    { command: ["fixture"], size: { cpus: 2 } },
  ], {
    signal: t.signal, deadlineMs,
    onEvent(index, event) {
      if (index === 0 && event.type === "accepted") advance = deadlineMs;
    },
    onSettled(job) {
      notifications.push(job);
      if (job.index === 1) throw new Error("the observer failed");
      if (job.index === 2) expired.resolve();
    },
  });
  try {
    await Promise.race([expired.promise, batch.then(() => assert.fail("The batch settled before the held guest was released"))]);
    assert.deepEqual(notifications.map(job => [job.index, job.outcome.status]), [[1, "refused"], [2, "queued"]]);
    assert.equal(notifications[0].outcome.reason.kind, "mount-denied");
    assert.equal(seed.server.active.size, 1);
    assert.deepEqual(seed.runs, ["hold"]);
  } finally {
    seed.release();
  }
  const results = await batch;
  assert.deepEqual(results.map(job => [job.index, job.outcome.status]), [[0, "done"], [1, "refused"], [2, "queued"]]);
  assert.deepEqual(notifications, [results[1], results[2], results[0]]);
});

test("a contested admission turn waits for an idle host before spilling onto a saturated one", async t => {
  const { reader, seed, member } = await enrollment(t, { cpus: 2, hostCpuPercent: 100 });
  const quiet = await member("quiet", ["guest-jobs"], {}, { cpus: 2, hostCpuPercent: 5 });
  // Advance the clock separately for the wait, the final dispatch and the observer after admission.
  let now = 0;
  t.mock.method(performance, "now", () => now);
  quiet.peer.starts.on("start", () => { now += 100; });
  let turns = 0;
  const admission = {
    select(_job, _targets, _fits, place) {
      if (++turns === 1) {
        now += 2000;
        assert.equal(place(new Set([quiet.key.id])), undefined);
        return;
      }
      return { placement: place(new Set()), release: async () => {} };
    },
  };
  const [result] = await pool(reader).schedule([guest()], { admission, signal: t.signal,
    onEvent(_, event) { if (event.type === "accepted") now += 7000; },
  });
  assert.equal(result.outcome.status, "done");
  assert.equal(now, 9100);
  assert.deepEqual(result.outcome.receipt.timings, { queuedMs: 2100, bootMs: 1, execMs: 2, stopMs: 3 });
  assert.deepEqual(seed.runs, []);
  assert.deepEqual(quiet.peer.runs, ["fixture"]);
});

test("project admission releases its turn while the accepted guest is still running", { skip: unixSocketUnavailable }, async t => {
  const { dir, seed, authority } = await enrollment(t, { cpus: 2 });
  await enrolledControl(t, dir, seed.address.url, { seed: seed.address, self: authority.self });
  const [projectA, projectB] = [join(dir, "project-a"), join(dir, "project-b")];
  await Promise.all([mkdir(projectA), mkdir(projectB)]);
  await using fleet = await openFleet({ home: dir, roots: false, signal: t.signal });
  const accepted = Promise.withResolvers();
  const started = once(seed.starts, "guest");
  const first = fleet.schedule({ command: ["hold"], size: {} }, {
    signal: t.signal, project: projectA, onEvent(event) { if (event.type === "accepted") accepted.resolve(); },
  });
  try {
    await Promise.race([Promise.all([accepted.promise, started]), first.then(() => assert.fail("Held guest finished before admission"))]);
    const stop = new AbortController();
    const waiting = fleet.schedule({ command: ["fixture"], size: { cpus: 2 } }, { signal: stop.signal, project: projectA });
    try {
      const second = await fleet.schedule({ command: ["fixture"], size: {} }, { signal: t.signal, project: projectB });
      assert.equal(second.outcome.status, "done");
      assert.equal(seed.server.active.size, 1);
      assert.deepEqual(seed.runs, ["hold", "fixture"]);
    } finally {
      const reason = new Error("cancel the queued check");
      stop.abort(reason);
      await assert.rejects(waiting, error => error === reason);
    }
  } finally {
    seed.release();
  }
  assert.equal((await first).outcome.status, "done");
});

test("fabric approve treats a provider's own identity as approved, on the seed and on a joined provider", { skip: unixSocketUnavailable, timeout: 10_000 }, async t => {
  const { dir, seed, authority, member } = await enrollment(t);
  const changes = [];
  const record = (request, response) => {
    changes.push(`${request.method} ${request.url}`);
    response.end(JSON.stringify({ changed: true }));
  };
  const own = id => `${id} is this provider. It runs its own workspace commands without approval.\n`;
  const atSeed = await installedFabric(t, dir, seed.address.url, { seed: seed.address, self: authority.self }, record);
  for (const options of [[], ["--workspace-commands"]]) {
    const seedSelf = await atSeed("approve", seed.address.id, ...options);
    assert.equal(seedSelf.code, 0, seedSelf.stderr);
    assert.equal(seedSelf.stdout, own(seed.address.id));
    assert.equal(seedSelf.stderr, "");
  }
  assert.deepEqual(changes, []);
  const unflagged = await atSeed("approve", (await member("gamma", ["guest-jobs"])).key.id);
  assert.equal(unflagged.code, 1);
  assert.match(unflagged.stderr, /fabric approve requires PROVIDER_ID --workspace-commands/);
  assert.deepEqual(changes, []);

  const beta = await member("beta", ["guest-jobs"]);
  const other = await atSeed("approve", beta.key.id, "--workspace-commands");
  assert.equal(other.code, 0, other.stderr);
  assert.deepEqual(changes, [`PUT /workspace-access/${beta.key.id}`]);

  const betaHome = await directory(t);
  const atBeta = await installedFabric(t, betaHome, beta.peer.address.url, { seed: beta.access.seed, self: beta.access.access }, record);
  const joinedSelf = await atBeta("approve", beta.key.id, "--workspace-commands");
  assert.equal(joinedSelf.code, 0, joinedSelf.stderr);
  assert.equal(joinedSelf.stdout, own(beta.key.id));
  assert.equal(changes.length, 1);
  const seedAtBeta = await atBeta("approve", seed.address.id, "--workspace-commands");
  assert.equal(seedAtBeta.code, 0, seedAtBeta.stderr);
  assert.deepEqual(changes.at(-1), `PUT /workspace-access/${seed.address.id}`);
});

test("installed fabric ls prints each provider's backends after its ID", { skip: unixSocketUnavailable, timeout: 10_000 }, async t => {
  const { dir, seed, authority, member } = await enrollment(t);
  const beta = await member("beta", ["guest-jobs"]);
  const call = await installedFabric(t, dir, seed.address.url, { seed: seed.address, self: authority.self }, () => assert.fail("ls only reads the enrollment"));
  const rows = async () => {
    const listed = await call("ls");
    assert.equal(listed.code, 0, listed.stderr);
    assert.match(listed.stdout, /^  Offers .*TCP/m);
    return listed.stdout.trim().split("\n").filter(line => !line.startsWith(" ")).map(line => line.split(/\s+/));
  };
  const ready = await rows();
  assert.deepEqual(ready[0], ["PROVIDER", "STATE", "ID", "BACKENDS"]);
  assert.deepEqual(ready.slice(1).sort(), [
    ["beta", "ready", beta.key.id, "wasm,process"],
    ["seed", "ready", seed.address.id, "wasm,process"],
  ]);
  // Every provider, the local one included, names its selected route. A lone TCP route is not timed, and ls says so.
  const listed = (await call("ls")).stdout;
  const selects = listed.split("\n").filter(line => line.startsWith("  Selects "));
  assert.equal(selects.length, 2, listed);
  assert.ok(selects.every(line => line.includes("RTT not measured because it is the only TCP route")), listed);
  assert.equal(selects.filter(line => line.includes("This is the local provider.")).length, 1, listed);
  assert.doesNotMatch(listed, /RTT unavailable|Initial probe took 0\.000 ms/);
  const transport = await call("route", "beta");
  assert.equal(transport.code, 0, transport.stderr);
  const choice = JSON.parse(transport.stdout);
  assert.equal(choice.provider, beta.key.id);
  assert.deepEqual(choice.selected, { kind: "tcp", remote: "127.0.0.1", url: beta.peer.address.url, mbps: null });
  // A fresh ls never saw the stopped provider's capabilities. The seed's list still gives the name it enrolled under.
  await beta.peer.close();
  assert.deepEqual((await rows()).find(row => row[2] === beta.key.id), ["beta", "unreachable", beta.key.id, "-"]);
});

test("an installed dry run checks provider names against the fleet and names the next step", { skip: unixSocketUnavailable, timeout: 20_000 }, async t => {
  const { dir, seed, authority, member } = await enrollment(t);
  const beta = await member("beta", ["guest-jobs"]);
  const call = await installedFabric(t, dir, seed.address.url, { seed: seed.address, self: authority.self }, () => assert.fail("a dry run only reads the enrollment"));
  const plan = (target) => call("run", "--dry-run", "--on", target, "--no-project", "--", "true");
  const unknown = await plan("no-such-box");
  assert.notEqual(unknown.code, 0, unknown.stdout);
  assert.doesNotMatch(unknown.stdout, /fleet guest on no-such-box/);
  assert.match(unknown.stderr, /No ready provider named no-such-box\. Ready providers: beta, seed\. Check fabric status\./);
  assert.match((await plan("bta")).stderr, /No ready provider named bta\. Did you mean beta\?/);
  const known = await plan("beta");
  assert.equal(known.code, 0, known.stderr);
  assert.match(known.stdout, /fleet guest on beta/);
  await beta.peer.close();
  // A fresh CLI never reached the stopped provider, and still knows it by the name it enrolled under.
  const stopped = await plan("beta");
  assert.notEqual(stopped.code, 0);
  assert.match(stopped.stderr, /No ready provider named beta\. beta is enrolled but unreachable: .* Ready providers: seed\./);
  const byId = await plan(beta.key.id);
  assert.match(byId.stderr, new RegExp(`No ready provider named ${beta.key.id}\\. beta is enrolled but unreachable: `));
});

test("installed fabric status counts a machine enrolled twice once and names both enrollments", { skip: unixSocketUnavailable, timeout: 20_000 }, async t => {
  const { dir, seed, authority, member } = await enrollment(t);
  const host = "d".repeat(64);
  const lan = await member("mac-lan", ["guest-jobs"], {}, { host });
  const submit = await member("mac-submit", ["guest-jobs"], {}, { host });
  const call = await installedFabric(t, dir, seed.address.url, { seed: seed.address, self: authority.self }, () => assert.fail("status only reads the enrollment"));
  const listed = JSON.parse((await call("status", "--json")).stdout);
  assert.deepEqual(listed.machines.map(machine => machine.name), ["mac-lan", "mac-submit", "seed"]);
  assert.deepEqual(listed.hosts.map(entry => entry.providers).sort(), [[lan.key.id, submit.key.id], [seed.address.id]].sort());
  const printed = (await call("status")).stdout.split("\n");
  assert.equal(printed[0], "fixture · 2 machines · available guest capacity");
  assert.equal(printed.filter(line => /^mac-/.test(line)).length, 1, printed.join("\n"));
  assert.ok(printed.includes("  Same machine, counted once · also enrolled as mac-submit"), printed.join("\n"));
  // A stopped provider keeps the name it enrolled under in status. Without its capabilities it counts as its own machine.
  await submit.peer.close();
  const stopped = JSON.parse((await call("status", "--json")).stdout);
  assert.deepEqual(stopped.machines.find(machine => machine.id === submit.key.id).name, "mac-submit");
  assert.equal(stopped.hosts.length, 3);
});

test("a provider abort after boot identifies the stage and machine in the CLI and job history", { skip: unixSocketUnavailable }, async t => {
  const { dir, seed, authority } = await enrollment(t);
  const call = await installedFabric(t, dir, seed.address.url, { seed: seed.address, self: authority.self }, () => {});
  const run = await call("run", "--on", "seed", "--no-project", "--", "fixture", "abort-after-boot");
  assert.equal(run.code, 1, run.stderr);
  const expected = /Provider reported failure \(guest booted\): The operation was aborted · seed\. Check for side effects/;
  assert.match(run.stderr, expected);
  const [job] = JSON.parse((await call("ps", "--json")).stdout);
  assert.equal(job.state, "lost");
  assert.match(job.problem, expected);
  assert.equal(job.exitCode, undefined);
  assert.deepEqual(seed.runs, ["fixture"]);
});

test("job history records the selected provider's name for a job no provider admitted", { skip: unixSocketUnavailable, timeout: 20_000 }, async t => {
  const { dir, seed, authority, member } = await enrollment(t);
  const beta = await member("beta", ["guest-jobs"]);
  const call = await installedFabric(t, dir, seed.address.url, { seed: seed.address, self: authority.self }, () => {});
  const run = await call("run", "--on", beta.key.id, "--cpus", "64", "--deadline", "1s", "--no-project", "--", "true");
  assert.notEqual(run.code, 0, run.stdout);
  const [job] = JSON.parse((await call("ps", "--json")).stdout);
  assert.notEqual(job.state, "succeeded");
  assert.equal(job.placement, "beta");
  assert.match((await call("ps")).stdout, new RegExp(`${job.state} +\\S+ +beta +true`));
  assert.match((await call("explain", job.id)).stdout, /^true on beta · /);
});

test("a failed isolated job whose output shows a resolver error says to rerun with direct networking", { skip: unixSocketUnavailable, timeout: 20_000 }, async t => {
  const { dir, seed, authority } = await enrollment(t);
  const call = await installedFabric(t, dir, seed.address.url, { seed: seed.address, self: authority.self }, () => {});
  const hint = "Guest network was isolated; rerun with --network direct.";
  const offline = await call("run", "--on", "seed", "--no-project", "--", "fixture", "offline");
  assert.equal(offline.code, 101, offline.stderr);
  assert.match(offline.stderr, /Unknown host: static\.crates\.io/);
  // The hint ends what went wrong, and the exit line still closes the run.
  const lines = offline.stderr.trimEnd().split("\n");
  assert.equal(lines.at(-2), `fabric: ${hint}`);
  assert.match(lines.at(-1), /^fabric: exit 101 · /);
  const [job] = JSON.parse((await call("ps", "--json")).stdout);
  const explained = (await call("explain", job.id)).stdout;
  assert.match(explained, /Network: isolated/);
  assert.equal(explained.trimEnd().split("\n").at(-1), hint);
  // A failure without a resolver error, and a success, get no network hint.
  const failed = await call("run", "--on", "seed", "--no-project", "--", "fixture", "fail");
  assert.equal(failed.code, 7);
  assert.doesNotMatch(failed.stderr, /rerun with --network direct/);
  const [other] = JSON.parse((await call("ps", "--json")).stdout);
  assert.doesNotMatch((await call("explain", other.id)).stdout, /rerun with --network direct/);
});

test("installed fabric batch parses both formats and reports ordered receipts, failures and queued jobs", { skip: unixSocketUnavailable }, async t => {
  const { dir, seed, authority } = await enrollment(t);
  const call = await installedFabric(t, dir, seed.address.url, { seed: seed.address, self: authority.self }, () => assert.fail("batch only reads the enrollment"));
  const path = join(dir, "jobs");
  await writeFile(path, '# both formats\necho fixture\n{"command":"fixture","args":["fail"],"cwd":"/","env":{"CHECK":"1"},"cpus":1,"memoryMiB":64}\n');
  const batch = await call("batch", path, "--json");
  assert.equal(batch.code, 1, batch.stderr);
  assert.equal(batch.stderr, "");
  const [ok, failed, summary] = batch.stdout.trim().split("\n").map(JSON.parse);
  assert.deepEqual([ok.index, failed.index], [0, 1]);
  assert.equal(ok.outcome.receipt.backend.kind, "wasm");
  assert.equal(ok.outcome.receipt.provider.id, seed.address.id);
  assert.equal(failed.outcome.exitCode, 7);
  assert.deepEqual({ ...summary, elapsedMs: 0 }, { type: "summary", done: 1, failed: 1, queued: [], deadlineMs: 60_000, elapsedMs: 0 });

  // The unfittable jobs can expire without imposing a short admission budget on the receipt checks above.
  await writeFile(path, '{"command":"fixture","cpus":99}\n{"command":"fixture","cpus":99}\n');
  const expired = await call("batch", path, "--deadline", "500ms", "--json");
  assert.equal(expired.code, 1, expired.stderr);
  assert.equal(expired.stderr, "");
  const [queued, alsoQueued, expiredSummary] = expired.stdout.trim().split("\n").map(JSON.parse);
  assert.deepEqual([queued.index, alsoQueued.index], [0, 1]);
  assert.equal(queued.outcome.status, "queued");
  assert.equal(alsoQueued.outcome.status, "queued");
  assert.deepEqual({ ...expiredSummary, elapsedMs: 0 }, { type: "summary", done: 0, failed: 0, queued: [0, 1], deadlineMs: 500, elapsedMs: 0 });
  assert.deepEqual(seed.runs, ["/bin/sh", "fixture"]);

  await writeFile(path, 'echo fixture\n{"command":"fixture","args":["output"]}\n');
  const successful = await call("batch", path);
  assert.equal(successful.code, 0, successful.stderr);
  const lines = successful.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 7, successful.stdout);
  assert.match(lines[0], /^#1 exit 0 · seed · wasm · receipt \{/);
  assert.equal(lines[1], "#1 seed stdout | guest fixture");
  assert.match(lines[2], /^#2 exit 0 · seed · wasm · receipt \{/);
  assert.deepEqual(lines.slice(3, 6), ["#2 seed stdout | guest first", "#2 seed stdout | ", "#2 seed stdout | guest last"]);
  assert.match(lines[6], /^2 done, 0 failed, 0 queued · /);
  assert.equal(successful.stderr, "#2 seed stderr | guest diagnostic\n#2 seed stderr | continued\n");

  const previous = [...seed.runs];
  await writeFile(path, 'echo fixture\n{"command":"fixture","command":"duplicate"}\n');
  const malformed = await call("batch", path);
  assert.equal(malformed.code, 2);
  assert.match(malformed.stderr, /Batch line 2/);
  assert.deepEqual(seed.runs, previous);
});

test("installed fabric run keeps its receipt in history and writes it to the requested descriptor", { skip: unixSocketUnavailable }, async t => {
  const { dir, seed, authority } = await enrollment(t);
  const call = await installedFabric(t, dir, seed.address.url, { seed: seed.address, self: authority.self }, () => assert.fail("run only reads the enrollment"));
  const run = await call("run", "--no-project", "--preset", "fleet", "--", "fixture", "fail");
  assert.equal(run.code, 7, run.stderr);
  assert.equal(run.stdout, "guest fixture");
  const [, id] = /^fabric: job ([a-f0-9-]+) · guest · no automatic project mount\n/.exec(run.stderr) ?? assert.fail(run.stderr);
  // Without a terminal the run still ends with one line for people and agents, and the JSON receipt stays off stderr.
  assert.match(run.stderr, new RegExp(`\\nfabric: exit 7 · seed wasm · \\d+\\.\\d s · fabric explain ${id.slice(0, 8)}\\n$`));
  assert.doesNotMatch(run.stderr, /fabric: receipt/);
  const receipt = JSON.parse((await call("inspect", id, "--json")).stdout).receipt;
  assert.equal(receipt.provider.id, seed.address.id);
  assert.equal(receipt.backend.kind, "wasm");
  assert.ok((await call("explain", id)).stdout.includes(`Job ${id} · provider job ${receipt.job}`));

  // --report-fd takes the run's reports, the JSON receipt and the exit line, and leaves stderr to the guest.
  const reported = await call.reports("run", "--no-project", "--preset", "fleet", "--report-fd", "3", "--", "fixture", "output");
  assert.equal(reported.code, 0, reported.reports);
  assert.equal(reported.stdout, "guest first\n\nguest last");
  assert.equal(reported.stderr, "guest diagnostic\ncontinued\n");
  const reportedReceipt = JSON.parse(/^fabric: receipt (.+)$/m.exec(reported.reports)?.[1] ?? assert.fail(reported.reports));
  assert.equal(reportedReceipt.provider.id, seed.address.id);
  assert.match(reported.reports, /\nfabric: exit 0 · seed wasm · \d+\.\d s · fabric explain [a-f0-9]{8}\n$/);
});

test("a closed stdout reader leaves the fleet job running and its logs available", { skip: unixSocketUnavailable }, async t => {
  const { dir, seed, authority } = await enrollment(t);
  const call = await installedFabric(t, dir, seed.address.url, { seed: seed.address, self: authority.self }, () => assert.fail("run only reads the enrollment"));
  const headless = await call.closedStdout("run", "--no-project", "--preset", "fleet", "--", "fixture", "output");
  assert.equal(headless.code, 0, headless.stderr);
  assert.doesNotMatch(headless.stderr, /EPIPE|Error/);
  const [, headlessId] = /^fabric: job ([a-f0-9-]+) /.exec(headless.stderr) ?? assert.fail(headless.stderr);
  assert.match(headless.stderr, new RegExp(`\\nfabric: exit 0 · seed wasm · \\d+\\.\\d s · fabric explain ${headlessId.slice(0, 8)}\\n$`));
  const kept = JSON.parse((await call("inspect", headlessId, "--json")).stdout);
  assert.equal(kept.state, "succeeded");
  assert.equal(kept.exitCode, 0);
  assert.deepEqual(kept.readerClosed, ["stdout"]);
  assert.equal(kept.problem, undefined);
  assert.equal((await call("logs", headlessId)).stdout, "guest first\n\nguest lastguest diagnostic\ncontinued\n");
  assert.match((await call("explain", headlessId)).stdout, /The local reader of stdout closed\. The job kept running/);
});

test("fleet scheduling refuses a job too large for one peer frame before placing anything", async t => {
  const { seed, reader } = await enrollment(t);
  const big = guest("fixture", undefined, { args: Array.from({ length: 20 }, () => "a".repeat(60_000)) });
  await assert.rejects(pool(reader).schedule([guest(), big], { deadlineMs: 5_000 }), /Job 2: .*at most 1 MiB/);
  // Placement adds cpus and memoryMiB after validation, so a job that fits only without them is refused too.
  const full = Array.from({ length: 17 }, () => "a".repeat(60_000));
  const encoded = last => Buffer.byteLength(JSON.stringify({ kind: "guest", id: "00000000-0000-4000-8000-000000000000",
    grant: "x".repeat(43), job: { ...guest("fixture", undefined, { args: [...full, last] }), cpus: 9999, memoryMiB: 99_999_999 }, mountGrants: [] }));
  const edge = [...full, "a".repeat(1_048_576 - encoded("") + 1)];
  await assert.rejects(pool(reader).schedule([guest(), guest("fixture", undefined, { args: edge })], { deadlineMs: 5_000 }), /Job 2: .*at most 1 MiB/);
  assert.deepEqual(seed.runs, []);
});

test("installed fabric shell runs piped commands in a workspace it changes into first", { skip: unixSocketUnavailable, timeout: 10_000 }, async t => {
  const { dir, seed, authority } = await enrollment(t);
  const call = await installedFabric(t, dir, seed.address.url, { seed: seed.address, self: authority.self }, () => assert.fail("shell only reads the enrollment"));
  // Finding the workspace owner takes network round trips, and the piped input has ended by then.
  const shell = await call.input("pwd\nprintf shell-ran\nexit\n", "shell", "--cwd", "/workspace/work");
  assert.equal(shell.code, 0, shell.stderr);
  assert.equal(shell.stdout, "/workspace/work\nshell-ran");
});

const fleetUpdateTest = { skip: unixSocketUnavailable || needsFederationBuild, timeout: 300_000 };
const shaA = "a".repeat(40), shaB = "b".repeat(40);

test("fleet update moves an idle member's service to the new release and keeps its launcher and enrollment", fleetUpdateTest, async t => {
  const fleet = await managedProviderFixture(t);
  const { installDir, launcher, record } = await fleet.installMember(shaA);
  const before = { launcher: (await stat(launcher)).ino, membership: await readFile(join(fleet.memberHome, "membership.json")) };
  await fleet.release(shaB);
  const { code, stdout, stderr } = await fleet.fabric(["fleet", "update", shaB, "--providers", "member", "--deadline", "60s"]).done;
  assert.equal(code, 0, `${stdout}\n${stderr}\n${await fleet.calls()}`);
  assert.equal(stdout, `member  updated ${previewVersion(shaA)} -> ${previewVersion(shaB)}\n`);
  assert.match(stderr, /member staging[\s\S]*member updated/);
  await fleet.memberVersion(previewVersion(shaB));
  assert.equal((await stat(launcher)).ino, before.launcher);
  assert.deepEqual(await readFile(join(fleet.memberHome, "membership.json")), before.membership);
  assert.deepEqual(JSON.parse(await readFile(fleet.layout.recordPath, "utf8")), record);
  assert.equal(JSON.parse(await readFile(join(installDir, "app/node_modules/@fabric/cli/package.json"), "utf8")).version, previewVersion(shaB));
  await assert.rejects(stat(join(fleet.memberHome, "update-quiet-until")), { code: "ENOENT" });
  await assert.rejects(stat(join(fleet.prefix, "lib", ".fabric-update")), { code: "ENOENT" });
  const restarts = (await fleet.calls()).split("\n").filter(call => /systemctl .*restart|launchctl bootstrap/.test(call));
  assert.equal(restarts.length, 1);
  const again = await fleet.fabric(["fleet", "update", shaB, "--providers", "member"]).done;
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.stdout, `member  current ${previewVersion(shaB)}\n`);
});

test("fleet update refuses a member that is not the seed and keeps the installation when a package check fails", fleetUpdateTest, async t => {
  const fleet = await managedProviderFixture(t);
  const { installDir } = await fleet.installMember(shaA);
  const installed = async () => JSON.parse(await readFile(join(installDir, "app/node_modules/@fabric/cli/package.json"), "utf8")).version;
  const invite = join(fleet.root, "other.invite");
  await promisify(execFile)(process.execPath, [cliBin, "invite", "--out", invite], { env: fleet.seedEnv });
  const otherHome = join(fleet.root, "other");
  const other = startProvider(["join", "--invite-file", invite, "--name", "other", "--listen", "127.0.0.1:0", "--no-announce"],
    { ...fleet.env, FABRIC_HOME: otherHome });
  fleet.running.push(other);
  await other.ready;
  await fleet.release(shaB);
  const refused = await fleet.fabric(["fleet", "update", shaB, "--providers", "member"], otherHome).done;
  assert.equal(refused.code, 1, refused.stderr);
  assert.equal(refused.stdout, "member  refused  Only this provider and its fabric's seed can update it.\n");
  await assert.rejects(stat(join(fleet.prefix, "lib", ".fabric-update")), { code: "ENOENT" });

  const shaC = "c".repeat(40);
  await fleet.release(shaC, { packageVersions: { guest: "9.9.9" } });
  const failed = await fleet.fabric(["fleet", "update", shaC, "--providers", "member"]).done;
  assert.equal(failed.code, 1, failed.stderr);
  assert.match(failed.stdout, new RegExp(`^member  failed ${previewVersion(shaA)} -> ${previewVersion(shaA)}  The release did not pass its checks\\. .*Expected @fabric/guest version ${previewVersion(shaC)}, found 9\\.9\\.9`));
  assert.equal(await installed(), previewVersion(shaA));
  await fleet.memberVersion(previewVersion(shaA));
  await assert.rejects(stat(join(fleet.prefix, "lib", ".fabric-update")), { code: "ENOENT" });
  await assert.rejects(stat(join(fleet.memberHome, "update-quiet-until")), { code: "ENOENT" });
  assert.equal((await fleet.calls()).includes("restart") || (await fleet.calls()).includes("bootout"), false);

  // A release whose checksums CI did not sign is refused before install.sh runs.
  const shaD = "d".repeat(40);
  await fleet.release(shaD, { signed: { tamper: ["cli"] } });
  const unsigned = await fleet.fabric(["fleet", "update", shaD, "--providers", "member"]).done;
  assert.equal(unsigned.code, 1, unsigned.stderr);
  assert.match(unsigned.stdout, new RegExp(`^member  failed ${previewVersion(shaA)} -> ${previewVersion(shaA)}  The release did not pass its checks\\. .*@fabric/cli from \\S+ does not match its signed SHA-256`));
  assert.equal(await installed(), previewVersion(shaA));
  await assert.rejects(stat(join(fleet.prefix, "lib", ".fabric-update")), { code: "ENOENT" });
});

test("fleet update waits for a busy member, gives up at its deadline, can be cancelled, and never interrupts the job", fleetUpdateTest, async t => {
  const fleet = await managedProviderFixture(t);
  const { installDir } = await fleet.installMember(shaA);
  await fleet.release(shaB);
  await using cleanup = new AsyncDisposableStack();
  const busyJob = async () => {
    const child = spawn(process.execPath, [cliBin, "run", "--on", "member", "--no-project", "--cpus", "1", "--memory-mib", "256",
      "--stdin", "--", "sh", "-c", 'echo started; read line && [ "$line" = release ]'], { env: fleet.seedEnv });
    const done = once(child, "close");
    cleanup.defer(async () => {
      if (child.stdin.writable) child.stdin.end();
      await done;
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    await Promise.race([once(child.stdout, "data"), done.then(([code, signal]) => {
      assert.fail(`busy job exited before startup (${signal ?? code}): ${stderr}`);
    })]);
    const member = await fleet.memberVersion(previewVersion(shaA));
    assert.ok(member.freeSlots < member.slots);
    return {
      child,
      release() {
        assert.equal(child.signalCode ?? child.exitCode, null, stderr);
        child.stdin.end("release\n");
      },
      async finished() {
        const [code] = await done;
        assert.equal(code, 0, stderr);
      },
    };
  };

  const drainingUpdate = async deadline => {
    const update = fleet.fabric(["fleet", "update", shaB, "--providers", "member", "--deadline", deadline]);
    cleanup.defer(async () => {
      if (update.child.exitCode === null && update.child.signalCode === null) update.child.kill("SIGINT");
      await update.done;
    });
    const draining = Promise.withResolvers();
    update.child.stderr.on("data", () => {
      if (update.output().stderr.includes("member draining")) draining.resolve();
    });
    await Promise.race([draining.promise, update.done.then(({ code, stderr, stdout }) => {
      assert.fail(`update exited before draining (${code}): ${stderr}\n${stdout}`);
    })]);
    return update;
  };

  const first = await busyJob();
  const expired = await fleet.fabric(["fleet", "update", shaB, "--providers", "member", "--deadline", "2s"]).done;
  assert.equal(expired.code, 1, expired.stderr);
  assert.match(expired.stdout, /^member {2}busy .* {2}Still busy at the drain deadline: 1 active job\.\n$/);
  await assert.rejects(stat(join(fleet.memberHome, "update-quiet-until")), { code: "ENOENT" });

  const cancelled = await drainingUpdate("60s");
  assert.match(await readFile(join(fleet.memberHome, "update-quiet-until"), "utf8"), /^\d{4}-/);
  cancelled.child.kill("SIGINT");
  const stopped = await cancelled.done;
  assert.equal(stopped.code, 130, stopped.stderr);
  assert.match(stopped.stdout, /^member {2}cancelled .* {2}Cancelled by SHA256:[0-9a-f]{64} before the swap\.\n$/);
  await assert.rejects(stat(join(fleet.memberHome, "update-quiet-until")), { code: "ENOENT" });
  await assert.rejects(stat(join(fleet.prefix, "lib", ".fabric-update")), { code: "ENOENT" });
  first.release();
  await first.finished();

  const second = await busyJob();
  const update = await drainingUpdate("90s");
  second.release();
  const waited = await update.done;
  assert.equal(waited.code, 0, waited.stderr);
  assert.match(waited.stderr, /member draining[\s\S]*member updated/);
  assert.equal(second.child.exitCode, 0, "the job finished before the swap");
  await second.finished();
  assert.equal(JSON.parse(await readFile(join(installDir, "app/node_modules/@fabric/cli/package.json"), "utf8")).version, previewVersion(shaB));
});

test("fleet update rolls back to the previous installation when the new release fails its guest check", fleetUpdateTest, async t => {
  const fleet = await managedProviderFixture(t);
  const { installDir, launcher, record } = await fleet.installMember(shaA);
  const before = { launcher: (await stat(launcher)).ino, membership: await readFile(join(fleet.memberHome, "membership.json")) };
  await fleet.release(shaB, { broken: true });
  const result = await fleet.fabric(["fleet", "update", shaB, "--providers", "member"]).done;
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stdout, new RegExp(`^member  rolled-back ${previewVersion(shaA)} -> ${previewVersion(shaA)}  The guest smoke test failed with 1\\. broken release`));
  await fleet.memberVersion(previewVersion(shaA));
  assert.equal(JSON.parse(await readFile(join(installDir, "app/node_modules/@fabric/cli/package.json"), "utf8")).version, previewVersion(shaA));
  assert.equal((await stat(launcher)).ino, before.launcher);
  assert.deepEqual(await readFile(join(fleet.memberHome, "membership.json")), before.membership);
  assert.deepEqual(JSON.parse(await readFile(fleet.layout.recordPath, "utf8")), record);
  await assert.rejects(stat(join(fleet.memberHome, "update-quiet-until")), { code: "ENOENT" });
  await assert.rejects(stat(join(fleet.prefix, "lib", ".fabric-update")), { code: "ENOENT" });
});
