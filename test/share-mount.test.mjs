import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { memberFetch } from "@fabric/client/file-grants";
import { redeemInvite, membershipClient } from "@fabric/client/discovery-enrollment";
import { ProviderRegistry } from "@fabric/client/discovery-registry";
import { EnrolledProviderPool } from "@fabric/client/provider-pool";
import { createFileExports } from "@fabric/provider/file-exports";
import { computeMembership } from "@fabric/provider/membership-service";
import { MemberStore, MembershipError } from "@fabric/provider/membership-store";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { createWorkspaceServer } from "@fabric/provider/workspace-provider";
import { localMembership } from "../packages/cli/src/local-membership.ts";
import { checkNative } from "../packages/cli/src/local.ts";

const built = existsSync(new URL("../dist/node/mf-manifest.json", import.meta.url));

const execute = promisify(execFile);
const direct = async address => address;
const bin = fileURLToPath(new URL("../packages/cli/src/main.ts", import.meta.url));

async function posted(fetch, url, token, key) {
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ op: "getattr", args: ["/hello"] }),
  });
  return { status: response.status, body: await response.json() };
}

test("fleet places mounts on an eligible provider and explains when none has room", async t => {
  const dir = await mkdtemp(join(tmpdir(), "fabric-mount-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "fixtures");
  await mkdir(root);
  await writeFile(join(root, "hello"), "hello");
  const seedKey = await providerIdentity(join(dir, "seed"));
  const authority = await MemberStore.open(join(dir, "authority.json"), seedKey.id, "seed", "files");
  const hash = "c".repeat(64);
  const guestBackend = { kind: "wasm", cost: "emulated", wasmKernel: hash, jit: false };
  let seedAddress;
  const files = createFileExports({
    exporter: seedKey.id,
    origin: () => seedAddress.url,
    accepted: async () => new Set([seedKey.id, ...authority.providers().map(provider => provider.id)]),
  });
  const runs = [];

  async function peer(name, startGuest) {
    let freeSlots = 1;
    const key = await providerIdentity(join(dir, name));
    let address;
    let client;
    const membership = computeMembership({
      id: key.id,
      verify: (token, scope) => {
        if (!client) throw new MembershipError(503, "The provider is joining");
        return client.check(token, scope);
      },
      address: () => address,
      capabilities: () => ({
        schema: 1, id: key.id, name, platform: process.platform, workspaces: ["work"],
        release: { name: `fabric_${hash}`, publisher: key.id, version: "0.0.0", artifactManifest: hash },
        contracts: { "fabric.run": [1] }, backends: [guestBackend], unavailable: [],
        limits: { cores: 1, capacitySlots: 1, maxGuestMemoryMiB: 128, maxSeconds: 10 },
      }),
      offer: () => ({ provider: key.id, freeCores: 1, freeSlots, freeMemoryMiB: 128, at: Date.now() }),
    });
    const server = await createWorkspaceServer({
      membership, providerId: key.id, name, workspaces: { work: dir }, cpus: 1, guestBackend,
      tls: { cert: key.cert, key: key.key, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" },
      startGuest,
    });
    t.after(async () => { if (server.listening) await server[Symbol.asyncDispose](); });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    address = { id: key.id, url: `https://127.0.0.1:${server.address().port}` };
    const code = await authority.invite(["guest-jobs"]);
    const access = await redeemInvite({ seed: seedAddress, fabricName: "files", code }, seedAddress, address, name, key);
    client = membershipClient(access, direct, key);
    return { key, address, occupy: () => { freeSlots = 0; } };
  }

  const seedMembership = computeMembership({
    id: seedKey.id, authority, verify: (token, scope) => authority.verify(token, seedKey.id, scope),
    address: () => seedAddress,
    capabilities: () => ({
      schema: 1, id: seedKey.id, name: "seed", platform: process.platform, workspaces: ["work"],
      release: { name: `fabric_${hash}`, publisher: seedKey.id, version: "0.0.0", artifactManifest: hash },
      contracts: { "fabric.run": [1] }, backends: [guestBackend], unavailable: [],
      limits: { cores: 1, capacitySlots: 1, maxGuestMemoryMiB: 128, maxSeconds: 10 },
    }),
    offer: () => ({ provider: seedKey.id, freeCores: 1, freeSlots: 1, freeMemoryMiB: 128, at: Date.now() }),
  });
  const seed = await createWorkspaceServer({
    membership: seedMembership, files, providerId: seedKey.id, name: "seed", workspaces: { work: dir }, cpus: 1, guestBackend,
    tls: { cert: seedKey.cert, key: seedKey.key, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" },
    startGuest: () => { throw new Error("The export host was not asked to run this job"); },
  });
  t.after(async () => {
    await files.close();
    if (seed.listening) await seed[Symbol.asyncDispose]();
  });
  seed.listen(0, "127.0.0.1");
  await once(seed, "listening");
  seedAddress = { id: seedKey.id, url: `https://127.0.0.1:${seed.address().port}` };

  const runner = await peer("runner", async job => {
    runs.push(job.command);
    const mount = job.mounts?.[0];
    assert.equal(mount?.grant.exporter, seedKey.id);
    assert.equal(mount?.mode, "ro");
    const filesystem = new URL("v1/filesystem", mount.grant.url);
    const fetch = memberFetch({ id: seedKey.id, url: new URL(mount.grant.url).origin }, runner.key);
    const denied = await posted(memberFetch({ id: seedKey.id, url: new URL(mount.grant.url).origin }, seedKey), filesystem, mount.grant.token);
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.message, "wrong recipient");
    const read = await posted(fetch, filesystem, mount.grant.token);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.result.size, 5);
    return { exitCode: 0, stdout: "hello\n", stderr: "", placement: { mode: "local", guest: { onlineCpus: 1, online: "0", linuxMemTotalMiB: 48 } },
      timing: { bootMs: 1, execMs: 2, stopMs: 3 } };
  });
  const outsider = await peer("outsider", () => { throw new Error("A refused grant must not start the guest"); });
  await files.publish({ name: "fixtures", directory: root, mode: "ro", allow: [runner.key.id], ttlMs: 60_000 });

  const reader = membershipClient({ fabricName: "files", seed: seedAddress, access: authority.self }, direct);
  const pool = new EnrolledProviderPool(new ProviderRegistry({ client: reader, selfId: seedKey.id }), reader, seedKey);
  const mounted = { isolation: "guest", command: "cat", args: ["/work/hello"], memoryMiB: 64, mounts: [{ export: "fixtures", at: "/work", mode: "ro" }] };
  const [served] = await pool.schedule([{ ...mounted, where: { kind: "any" } }], { deadlineMs: 5_000 });
  assert.equal(served.outcome.status, "done", JSON.stringify(served));
  assert.equal(served.outcome.stdout, "hello\n");
  assert.equal(served.provider.id, runner.address.id);
  assert.deepEqual(runs, ["cat"]);
  runner.occupy();
  const [queued, pinned] = await pool.schedule([
    { ...mounted, where: { kind: "any" } },
    { ...mounted, where: { kind: "provider", id: outsider.address.id } },
  ], { deadlineMs: 750 });
  assert.equal(queued.outcome.status, "queued", JSON.stringify(queued));
  assert.match(queued.outcome.reason.find(item => item.name === "seed").why, /fixtures.*wrong recipient/);
  assert.match(queued.outcome.reason.find(item => item.name === "runner").why, /0 free slots/);
  assert.equal(pinned.outcome.status, "queued", JSON.stringify(pinned));
  assert.match(pinned.outcome.reason.find(item => item.name === "outsider").why, /fixtures.*wrong recipient/);
  assert.deepEqual(runs, ["cat"]);
});

test("installed fabric selects the provider's available backend and mounts only on eligible Wasm guests", { timeout: 90_000, skip: built ? false : "needs a built checkout: run npm run build" }, async t => {
  const stage = await mkdtemp(join(tmpdir(), "fabric-share-cli-"));
  const shared = join(stage, "shared");
  const work = join(stage, "work");
  await mkdir(shared);
  await mkdir(work);
  await writeFile(join(shared, "hello"), "hello");
  const membership = localMembership(stage);
  const share = [];
  t.after(async () => {
    for (const child of share) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    }
    await membership.close();
    await rm(stage, { recursive: true, force: true });
  });
  const otherWork = join(stage, "other");
  await mkdir(otherWork);
  await membership.up("a", { work });
  const other = await membership.join("a", "b", { work: otherWork });
  const native = await checkNative();
  const guest = await membership.call("a", "run", "--preset", "fleet", "--", "uname", "-s");
  assert.equal(guest.stdout, "Linux\n");
  const receipt = line => JSON.parse(line.match(/^fabric: receipt (.+)$/m)[1]);
  const fleetReceipt = receipt(guest.stderr);
  assert.equal(fleetReceipt.backend.kind, native.available ? "native-vm" : "wasm", guest.stderr);
  if (native.available) assert.equal(fleetReceipt.backend.nativeLinuxImage, native.imageDigest);
  t.diagnostic(guest.stderr.trim());

  const child = spawn(process.execPath, [bin, "share", shared, "--as", "fixtures", "--allow", other, "--mode", "rw", "--ttl", "10m"], {
    env: { ...process.env, FABRIC_HOME: membership.home("a") }, stdio: ["ignore", "pipe", "pipe"],
  });
  share.push(child);
  let output = "";
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`fabric share did not publish. ${output}`)), 15_000);
    child.stdout.setEncoding("utf8").on("data", chunk => {
      output += chunk;
      if (output.includes("Mount grants are issued to")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", code => reject(new Error(`fabric share exited ${code}. ${output}`)));
  });
  await ready;
  const mountedRun = await membership.call("a", "run", "--preset", "fleet", "--mount", "fixtures:/work:ro", "--", "sha256sum", "/work/hello");
  assert.match(mountedRun.stdout, /^2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824\s+\/work\/hello$/m);
  assert.equal(receipt(mountedRun.stderr).provider.id, other);
  assert.equal(receipt(mountedRun.stderr).backend.kind, "wasm");
  assert.match(receipt(mountedRun.stderr).decided.backendReason, /exports require Wasm/);
  t.diagnostic(`fabric run --preset fleet --mount fixtures:/work:ro -- sha256sum /work/hello\n${mountedRun.stdout}${mountedRun.stderr.trim()}`);
  const jobs = join(stage, "jobs");
  await writeFile(jobs, `${JSON.stringify({
    command: "/bin/sh", args: ["-ec", "sha256sum /work/hello && printf guest > /work/from-guest"],
    memoryMiB: 128,
    mounts: [{ export: "fixtures", at: "/work", mode: "rw" }],
  })}\n`);
  const batch = await membership.call("a", "batch", jobs, "--deadline", "60s", "--json");
  const job = JSON.parse(batch.stdout.trim().split("\n")[0]);
  assert.equal(job.outcome.status, "done", batch.stdout);
  assert.equal(job.outcome.exitCode, 0, job.outcome.stderr);
  assert.match(job.outcome.stdout, /^2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824\s+\/work\/hello$/m);
  assert.equal(job.provider.id, other);
  assert.equal(await readFile(join(shared, "from-guest"), "utf8"), "guest");
});

test("a process job and a workspace shell refuse a mount before any provider runs it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fabric-mount-cli-"));
  try {
    const batch = join(dir, "jobs");
    await writeFile(batch, '{"isolation":"process","command":"true","mounts":[{"export":"fixtures","at":"/work","mode":"ro"}]}\n');
    const result = await execute(process.execPath, [bin, "batch", batch], { env: { ...process.env, FABRIC_HOME: dir } }).then(
      () => ({ code: 0, stderr: "", stdout: "" }),
      error => ({ code: error.code, stderr: error.stderr, stdout: error.stdout }),
    );
    assert.equal(result.code, 2);
    assert.match(result.stderr, /native process and cannot mount an export/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
