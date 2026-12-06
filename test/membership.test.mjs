import assert from "node:assert/strict";
import { randomUUID, X509Certificate, createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { membershipWire } from "@fabric/contract/membership";
import { pinnedRequest, readMembershipBody } from "@fabric/contract/membership-tls";
import { redeemInvite, membershipClient } from "@fabric/client/discovery-enrollment";
import { ProviderRegistry } from "@fabric/client/discovery-registry";
import { discoveredWorkspace } from "@fabric/client/discovered-workspace";
import { computeMembership } from "@fabric/provider/membership-service";
import { LocalMemberScopes, MemberStore, MembershipError } from "@fabric/provider/membership-store";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { createWorkspaceServer } from "@fabric/provider/workspace-provider";

const workspaceJob = { isolation: "process", command: "/bin/pwd", args: [], where: { kind: "workspace", cwd: "/workspace/work" } };
const direct = async address => address;
const auth = token => ({ authorization: `Bearer ${token}` });

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), "fabric-membership-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function provider(t, name, key, workspaces, verify, authority, localScopes) {
  const { id } = key;
  let address;
  const hash = "a".repeat(64);
  const membership = computeMembership({ id, authority, localScopes, verify, address: () => address,
    offer: () => ({ provider: id, freeCores: 1, freeSlots: 1, freeMemoryMiB: 64, at: Date.now() }),
    capabilities: () => ({
      schema: 1, id, name, platform: process.platform, workspaces: Object.keys(workspaces),
      release: { name: `fabric_${hash}`, publisher: id, version: "0.0.0", artifactManifest: hash },
      contracts: { "fabric.run": [1] }, backends: [{ kind: "process", cost: "host-user", user: "fixture" }],
      unavailable: [], limits: { cores: 1, capacitySlots: 1, maxGuestMemoryMiB: 64, maxSeconds: 10 },
    }),
  });
  const server = await createWorkspaceServer({ membership, providerId: id, name, workspaces, cpus: 1,
    tls: { cert: key.cert, key: key.key, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" },
    async startGuest({ command }, { signal, onEvent }) {
      assert.ok(["fixture", "wait"].includes(command));
      if (command === "wait") {
        onEvent({ type: "booted" });
        await delay(5_000, undefined, { signal });
      }
      return { exitCode: 0, stdout: "guest fixture" };
    },
  });
  const close = async () => {
    if (!server.listening) return;
    server.cancelJobs();
    await server[Symbol.asyncDispose]();
  };
  t.after(close);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  address = { id, url: `https://127.0.0.1:${server.address().port}` };
  return { address, server, close };
}

async function enrollment(t) {
  const dir = await directory(t);
  const seedKey = await providerIdentity(join(dir, "seed"));
  const authority = await MemberStore.open(join(dir, "authority.json"), seedKey.id, "fixture");
  const seed = await provider(t, "seed", seedKey, { work: dir }, (token, scope) => authority.verify(token, seedKey.id, scope), authority);
  const reader = membershipClient({ fabricName: "fixture", seed: seed.address, access: authority.self }, direct);

  async function member(name, scopes, workspaces = {}) {
    const key = await providerIdentity(join(dir, name));
    const localScopes = await LocalMemberScopes.open(join(dir, name, "local-scopes.json"));
    let client;
    const peer = await provider(t, name, key, workspaces, (token, scope) => {
      if (!token) throw new MembershipError(401, "A grant is required");
      return client.check(token, scope).catch(error => { throw new MembershipError(error.status ?? 503, "Authority refused grant"); });
    }, undefined, localScopes);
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

test("real job handlers enforce grant scope, audience and ownership and deny revoked grants on admission", async t => {
  const { seed, authority, member } = await enrollment(t);
  const beta = await member("beta", ["guest-jobs"]);
  const gamma = await member("gamma", ["guest-jobs", "workspace-commands"]);
  const guest = await beta.client.grant(seed.address.id, "guest-jobs");
  const peerGuest = await beta.client.grant(gamma.peer.address.id, "guest-jobs");
  const gammaGuest = await gamma.client.grant(seed.address.id, "guest-jobs");
  const workspace = await gamma.client.grant(seed.address.id, "workspace-commands");
  assert.equal(new Set([guest, peerGuest, gammaGuest, workspace]).size, 4);
  await assert.rejects(beta.client.grant(seed.address.id, "workspace-commands"), { status: 403 });
  await assert.rejects(redeemInvite(beta.invite, seed.address, beta.peer.address, "beta", beta.key), { status: 403 });
  const path = `/v1/jobs/${seed.address.id}/${randomUUID()}`;
  await outcome(await request(seed.address, path, guest, "POST", workspaceJob), 401);
  await outcome(await request(seed.address, path, guest, "DELETE"), 401);
  assert.match(await outcome(await request(seed.address, path, workspace, "POST", workspaceJob), 200), /"status":"done","exitCode":0/);
  const peerPath = `/v1/jobs/${gamma.key.id}/${randomUUID()}`;
  await outcome(await request(gamma.peer.address, peerPath, workspace, "POST", workspaceJob, gamma.key), 403);
  await outcome(await request(seed.address, "/v1/runs", workspace, "POST", { command: "fixture" }), 401);
  await outcome(await request(seed.address, "/v1/runs", peerGuest, "POST", { command: "fixture" }), 401);
  await outcome(await request(seed.address, "/v1/runs", beta.access.access.credential, "POST", { command: "fixture" }), 401);
  assert.match(await outcome(await request(gamma.peer.address, "/v1/runs", peerGuest, "POST", { command: "fixture" }), 200), /guest fixture/);

  const active = await request(seed.address, "/v1/runs", guest, "POST", { command: "wait" });
  const [jobId] = seed.server.active.keys();
  assert.ok(jobId);
  const cancel = `/v1/runs/${jobId}`;
  await outcome(await request(seed.address, cancel, gammaGuest, "DELETE"), 403);
  const stopped = outcome(active, 200);
  await outcome(await request(seed.address, cancel, guest, "DELETE"), 204);
  await stopped;

  const previous = await request(gamma.peer.address, "/v1/runs", peerGuest, "POST", { command: "wait" });
  const [peerJob] = gamma.peer.server.active.keys();
  const previousDone = outcome(previous, 200);
  assert.equal(await authority.revoke(beta.key.id), true);
  await outcome(await request(gamma.peer.address, `/v1/runs/${randomUUID()}`, peerGuest, "DELETE"), 401);
  await outcome(await request(gamma.peer.address, "/v1/runs", peerGuest, "POST", { command: "fixture" }), 401);
  await outcome(await request(seed.address, "/v1/runs", guest, "POST", { command: "fixture" }), 401);
  await assert.rejects(beta.client.grant(seed.address.id, "guest-jobs"), { status: 401 });
  const otherPeer = await gamma.client.grant(gamma.peer.address.id, "guest-jobs");
  await outcome(await request(gamma.peer.address, `/v1/runs/${peerJob}`, otherPeer, "DELETE"), 403);
  await outcome(await request(gamma.peer.address, `/v1/runs/${peerJob}`, peerGuest, "DELETE"), 204);
  assert.match(await previousDone, /"type":"error","error":\{"name":"AbortError"/);
  assert.match(await outcome(await request(seed.address, "/v1/runs", gammaGuest, "POST", { command: "fixture" }), 200), /guest fixture/);
});

test("an admitted guest job can be cancelled at a joined provider while the seed is down", async t => {
  const { seed, member } = await enrollment(t);
  const destination = await member("destination", ["guest-jobs"]);
  const caller = await member("caller", ["guest-jobs"]);
  const token = await caller.client.grant(destination.key.id, "guest-jobs");
  const active = await request(destination.peer.address, "/v1/runs", token, "POST", { command: "wait" });
  const [job] = destination.peer.server.active.keys();
  assert.ok(job);
  await seed.close();
  await outcome(await request(destination.peer.address, "/v1/runs", token, "POST", { command: "fixture" }), 503);
  await outcome(await request(destination.peer.address, `/v1/runs/${job}`, token, "DELETE"), 204);
  assert.match(await outcome(active, 200), /"type":"error","error":\{"name":"AbortError"/);
  assert.equal(destination.peer.server.active.size, 0);
});

test("only the admitted workspace credential and TLS key can cancel while the seed is down", async t => {
  const { dir, seed, member } = await enrollment(t);
  const destination = await member("destination", ["guest-jobs"], { work: dir });
  const caller = await member("caller", ["guest-jobs"]);
  const other = await member("other", ["guest-jobs"]);
  await destination.localScopes.setWorkspaceAccess(caller.key.id, true);
  await destination.localScopes.setWorkspaceAccess(other.key.id, true);
  const token = await caller.client.grant(destination.key.id, "workspace-commands");
  const path = `/v1/jobs/${destination.key.id}/${randomUUID()}`;
  const active = await request(destination.peer.address, path, token, "POST",
    { ...workspaceJob, command: "/bin/sleep", args: ["30"] }, caller.key);
  await seed.close();
  await outcome(await request(destination.peer.address, path, token, "DELETE"), 401);
  await outcome(await request(destination.peer.address, path, token, "DELETE", undefined, other.key), 503);
  await outcome(await request(destination.peer.address, path, token, "DELETE", undefined, caller.key), 204);
  assert.match(await outcome(active, 200), /"status":"killed","signal":"SIGTERM"/);
  assert.equal(destination.peer.server.active.size, 0);
});

for (const method of ["POST", "DELETE"]) {
  test(`a seed workspace invite does not authorize ${method} on a joined provider`, async t => {
    const { dir, member } = await enrollment(t);
    const destination = await member("destination", ["guest-jobs"], { work: dir });
    const caller = await member("caller", ["guest-jobs", "workspace-commands"]);
    const token = await caller.client.grant(destination.key.id, "workspace-commands");
    const path = `/v1/jobs/${destination.key.id}/${randomUUID()}`;
    const job = method === "POST" ? workspaceJob : undefined;
    await outcome(await request(destination.peer.address, path, token, method, job, caller.key), 403);
  });
}

test("joined workspace admission requires local approval and the approved member's TLS key", async t => {
  const { dir, seed, member } = await enrollment(t);
  const destination = await member("destination", ["guest-jobs"], { work: dir });
  const caller = await member("caller", ["guest-jobs"]);
  const other = await member("other", ["guest-jobs"]);
  const token = await caller.client.grant(destination.key.id, "workspace-commands");
  const path = `/v1/jobs/${destination.key.id}/${randomUUID()}`;
  await outcome(await request(seed.address, "/v1/membership/grants", caller.access.access.credential, "POST",
    { audience: destination.key.id, scope: "workspace-commands" }), 403);
  await outcome(await request(destination.peer.address, path, token, "POST", workspaceJob, caller.key), 403);
  assert.equal(await destination.localScopes.setWorkspaceAccess(caller.key.id, true), true);
  assert.equal(await destination.localScopes.setWorkspaceAccess(other.key.id, true), true);
  await outcome(await request(destination.peer.address, path, token, "POST", workspaceJob, other.key), 403);
  await outcome(await request(destination.peer.address, path, token, "POST", workspaceJob), 401);
  assert.match(await outcome(await request(destination.peer.address, path, token, "POST", workspaceJob, caller.key), 200),
    /"status":"done","exitCode":0/);
  assert.equal(await destination.localScopes.setWorkspaceAccess(caller.key.id, false), true);
  await outcome(await request(destination.peer.address, path, token, "POST", workspaceJob, caller.key), 403);
});

test("registry adds late peers and retains unreachable owners and conflicts", async t => {
  const { dir, seed, authority, reader, member } = await enrollment(t);
  const registry = new ProviderRegistry({ client: reader, selfId: seed.address.id });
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

test("discovered workspace routes to one owner, refuses missing approval and never chooses between claimants", async t => {
  const { dir, seed, seedKey, reader, member } = await enrollment(t);
  const beta = await member("beta", ["guest-jobs"], { build: dir });
  const registry = new ProviderRegistry({ client: reader });
  const session = discoveredWorkspace({ registry, client: reader, identity: seedKey, caller: seed.address.id });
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
  assert.equal(Buffer.from(events[1].chunk.base64, "base64").toString(), "build output");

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
