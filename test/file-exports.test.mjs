import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pinnedRequest, readMembershipBody } from "@fabric/contract/membership-tls";
import { createFileExports } from "@fabric/provider/file-exports";
import { computeMembership } from "@fabric/provider/membership-service";
import { MemberStore } from "@fabric/provider/membership-store";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { createWorkspaceServer } from "@fabric/provider/workspace-provider";

const job = "job-one";

async function document(response) {
  const text = new TextDecoder().decode(await readMembershipBody(response, 64 * 1024));
  return { status: response.statusCode, body: JSON.parse(text) };
}

async function openFabric(t) {
  const dir = await mkdtemp(join(tmpdir(), "fabric-files-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "fixtures");
  await mkdir(root);
  await writeFile(join(root, "hello"), "hello");
  const seedKey = await providerIdentity(join(dir, "seed"));
  const authority = await MemberStore.open(join(dir, "authority.json"), seedKey.id, "seed", "files");
  let address;
  const files = createFileExports({
    exporter: seedKey.id,
    origin: () => address.url,
    accepted: async () => new Set([seedKey.id, ...authority.providers().map(provider => provider.id)]),
  });
  const hash = "b".repeat(64);
  const membership = computeMembership({
    id: seedKey.id, authority, verify: (token, scope) => authority.verify(token, seedKey.id, scope),
    address: () => address,
    capabilities: () => ({
      schema: 1, id: seedKey.id, name: "seed", platform: process.platform, workspaces: ["work"],
      release: { name: `fabric_${hash}`, publisher: seedKey.id, version: "0.0.0", artifactManifest: hash },
      contracts: { "fabric.run": [1] }, backends: [{ kind: "wasm", cost: "emulated", wasmKernel: hash, jit: false }],
      unavailable: [], limits: { cores: 1, capacitySlots: 1, maxGuestMemoryMiB: 64, maxSeconds: 10 },
    }),
    offer: () => ({ provider: seedKey.id, freeCores: 1, freeSlots: 1, freeMemoryMiB: 64, freeGuestBudgetMiB: 64, at: Date.now() }),
  });
  const server = await createWorkspaceServer({
    membership, files, providerId: seedKey.id, name: "seed", workspaces: { work: dir }, cpus: 1,
    tls: { cert: seedKey.cert, key: seedKey.key, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" },
    startGuest: () => { throw new Error("This test does not run guests"); },
  });
  t.after(async () => {
    await files.close();
    if (server.listening) await server[Symbol.asyncDispose]();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  address = { id: seedKey.id, url: `https://127.0.0.1:${server.address().port}` };

  async function enroll(name) {
    const key = await providerIdentity(join(dir, name));
    await authority.join(await authority.invite(["guest-jobs"]), "files", { id: key.id, name, url: "https://127.0.0.1:9" });
    return key;
  }

  function post(key, path, payload, headers = {}) {
    return pinnedRequest(address, path, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(payload),
    }, key).then(document);
  }

  return { root, files, seedKey, authority, enroll, post };
}

function readFileGrant(fabric, key, name, token) {
  return fabric.post(key, `/v1/files/${name}/v1/filesystem`, { op: "getattr", args: ["/hello"] }, { authorization: `Bearer ${token}` });
}

test("a sharing provider issues a job grant and serves the file to that recipient", async t => {
  const fabric = await openFabric(t);
  const member = await fabric.enroll("reader");
  await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "rw", allow: [member.id], ttlMs: 60_000 });
  const grant = await fabric.post(member, "/v1/files/grants", { export: "fixtures", audience: member.id, job, mode: "rw" });
  assert.equal(grant.status, 200);
  assert.equal(grant.body.export, "fixtures");
  assert.equal(grant.body.mode, "rw");
  assert.equal(grant.body.job, job);
  assert.equal(grant.body.exporter, fabric.seedKey.id);
  assert.equal(grant.body.token.length, 64);
  const read = await readFileGrant(fabric, member, "fixtures", grant.body.token);
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.result.type, "file");
  assert.equal(read.body.result.size, 5);
});

test("file grants name the refusal for an unknown export, the wrong mode, the wrong recipient, expiry, and revocation", async t => {
  const fabric = await openFabric(t);
  const allowed = await fabric.enroll("allowed");
  const other = await fabric.enroll("other");
  await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "ro", allow: [allowed.id], ttlMs: 60_000 });
  await fabric.files.publish({ name: "brief", directory: fabric.root, mode: "rw", allow: [allowed.id], ttlMs: 30 });

  const unknown = await fabric.post(allowed, "/v1/files/grants", { export: "missing", audience: allowed.id, job, mode: "ro" });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error, "unknown export");

  const mode = await fabric.post(allowed, "/v1/files/grants", { export: "fixtures", audience: allowed.id, job, mode: "rw" });
  assert.equal(mode.status, 403);
  assert.equal(mode.body.error, "wrong mode");

  const recipient = await fabric.post(other, "/v1/files/grants", { export: "fixtures", audience: other.id, job, mode: "ro" });
  assert.equal(recipient.status, 403);
  assert.equal(recipient.body.error, "wrong recipient");

  const issued = await fabric.post(allowed, "/v1/files/grants", { export: "fixtures", audience: allowed.id, job, mode: "ro" });
  assert.equal(issued.status, 200);
  const presented = await readFileGrant(fabric, other, "fixtures", issued.body.token);
  assert.equal(presented.status, 403);
  assert.equal(presented.body.error.message, "wrong recipient");

  const expiring = await fabric.post(allowed, "/v1/files/grants", { export: "brief", audience: allowed.id, job, mode: "rw" });
  assert.equal(expiring.status, 200);
  await delay(40);
  const expired = await readFileGrant(fabric, allowed, "brief", expiring.body.token);
  assert.equal(expired.status, 403);
  assert.equal(expired.body.error.message, "expired grant");

  const alive = await fabric.post(allowed, "/v1/files/grants", { export: "fixtures", audience: allowed.id, job: "job-two", mode: "ro" });
  assert.equal(alive.status, 200);
  assert.equal(await fabric.authority.revoke(allowed.id), true);
  const revokedUse = await readFileGrant(fabric, allowed, "fixtures", alive.body.token);
  assert.equal(revokedUse.status, 403);
  assert.equal(revokedUse.body.error.message, "revoked member");
  const revokedRequest = await fabric.post(allowed, "/v1/files/grants", { export: "fixtures", audience: allowed.id, job: "job-three", mode: "ro" });
  assert.equal(revokedRequest.status, 403);
  assert.equal(revokedRequest.body.error, "revoked member");
});
