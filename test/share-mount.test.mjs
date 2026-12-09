import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { memberFetch } from "@fabric/client/file-grants";
import { openFilesystem } from "@fabric/client/filesystem-client";
import { filesystemBytesType } from "@fabric/contract";
import { tlsPeerId } from "@fabric/contract/membership-tls";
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
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { mainModule as bin } from "../packages/cli/src/build-dir.ts";

const built = existsSync(new URL("../dist/node/mf-manifest.json", import.meta.url));

const execute = promisify(execFile);
const direct = async address => address;

async function posted(fetch, url, token, key) {
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ op: "getattr", args: ["/hello"] }),
  });
  return { status: response.status, body: await response.json() };
}

test("an enrolled mount reuses one verified socket and never replays an interrupted byte read", { timeout: 5000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "fabric-mount-connection-"));
  try {
    const exporter = await providerIdentity(join(dir, "exporter"));
    const runner = await providerIdentity(join(dir, "runner"));
    let handshakes = 0;
    const operations = [];
    const reading = Promise.withResolvers();
    const disconnected = Promise.withResolvers();
    await using server = createHttpsServer({
      cert: exporter.cert, key: exporter.key, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3",
    }, async (request, response) => {
      assert.equal(tlsPeerId(request.socket), runner.id);
      const { op, args } = await new Response(request).json();
      operations.push(op);
      if (op === "read") {
        response.writeHead(200, { "content-type": filesystemBytesType, "content-length": "4" });
        if (args[1] === 8) response.write(Buffer.of(1, 2), () => response.destroy());
        else if (args[1] === 12) {
          response.once("close", disconnected.resolve);
          response.flushHeaders();
          reading.resolve();
        }
        else response.end(Buffer.of(1, 2, 3, 4));
      } else {
        response.setHeader("content-type", "application/json");
        const result = op === "open" ? { handle: "file", writable: false }
          : op === "getattr" ? { type: "dir", version: 1 } : null;
        response.end(JSON.stringify({ result }));
      }
    });
    server.on("secureConnection", () => { handshakes++; });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `https://127.0.0.1:${server.address().port}`;
    const fetch = memberFetch({ id: exporter.id, url }, runner);
    try {
      const fs = openFilesystem(url, { token: "mount-token", fetch });
      const file = await fs.open("/file", { read: true, write: false, truncate: false, append: false });
      const reads = await Promise.all([file.read(0, 4), file.read(4, 4)]);
      assert.deepEqual(reads, [Uint8Array.of(1, 2, 3, 4), Uint8Array.of(1, 2, 3, 4)]);
      assert.equal(handshakes, 1);
      await assert.rejects(file.read(8, 4), { code: "ENOTCONN" });
      assert.deepEqual(operations, ["open", "read", "read", "read"]);
      assert.equal(handshakes, 1);
      assert.deepEqual(await fs.getattr("/"), { type: "dir", version: 1 });
      const controller = new AbortController();
      const pending = assert.rejects(fetch(url, {
        method: "POST", signal: controller.signal, body: JSON.stringify({ op: "read", args: ["file", 12, 4] }),
      }), { name: "AbortError" });
      await reading.promise;
      controller.abort();
      await pending;
      await disconnected.promise;
      await fs.close();
      assert.equal(handshakes, 3);
      assert.deepEqual(operations, ["open", "read", "read", "read", "getattr", "read", "closeFile"]);
    } finally {
      fetch.close();
    }
    const wrong = memberFetch({ id: runner.id, url }, runner);
    try {
      await assert.rejects(wrong(url), /TLS identity.*does not match/);
      assert.equal(operations.length, 7);
    } finally {
      wrong.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a fleet job on another provider mounts with a grant bound to that provider, and placement skips providers without a grant", async t => {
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

  async function peer(name, startGuest, slots = 1) {
    let freeSlots = slots;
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
        backends: [guestBackend], unavailable: [],
        limits: { cores: 1, capacitySlots: slots, maxGuestMemoryMiB: 128, maxSeconds: 10 },
      }),
      offer: () => ({ provider: key.id, freeCores: slots, freeSlots, freeMemoryMiB: 128 * slots, freeGuestBudgetMiB: 128 * slots, at: Date.now() }),
    });
    const server = await createWorkspaceServer({
      membership, providerId: key.id, name, workspaces: { work: dir }, cpus: slots, guestBackends: [guestBackend],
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
      backends: [guestBackend], unavailable: [],
      limits: { cores: 1, capacitySlots: 1, maxGuestMemoryMiB: 128, maxSeconds: 10 },
    }),
    // The exporter has a grant but no room, so the jobs below run on the runner.
    offer: () => ({ provider: seedKey.id, freeCores: 1, freeSlots: 0, freeMemoryMiB: 128, freeGuestBudgetMiB: 128, at: Date.now() }),
  });
  const seed = await createWorkspaceServer({
    membership: seedMembership, files, providerId: seedKey.id, name: "seed", workspaces: { work: dir }, cpus: 1, guestBackends: [guestBackend],
    tls: { cert: seedKey.cert, key: seedKey.key, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" },
    startGuest: () => { throw new Error("The export host was not asked to run this job"); },
  });
  let certificateReads = 0;
  const observedSockets = new WeakSet();
  seed.prependListener("request", request => {
    const { socket } = request;
    if (!request.url?.endsWith("/v1/filesystem") || observedSockets.has(socket)) return;
    observedSockets.add(socket);
    const certificate = socket.getPeerCertificate.bind(socket);
    socket.getPeerCertificate = (...args) => {
      certificateReads++;
      return certificate(...args);
    };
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
    const wrong = memberFetch({ id: seedKey.id, url: filesystem.origin }, seedKey);
    try {
      const denied = await posted(wrong, filesystem, mount.grant.token);
      assert.equal(denied.status, 403);
      assert.equal(denied.body.error.message, "wrong recipient");
      for (let i = 0; i < 2; i++) {
        const read = await posted(fetch, filesystem, mount.grant.token);
        assert.equal(read.status, 200, JSON.stringify(read.body));
        assert.equal(read.body.result.size, 5);
      }
    } finally {
      wrong.close();
      fetch.close();
    }
    return { exitCode: 0, stdout: "hello\n", stderr: "", placement: { mode: "local", guest: { onlineCpus: 1, online: "0", linuxMemTotalMiB: 48 } },
      timing: { bootMs: 1, execMs: 2, stopMs: 3 } };
  });
  // The outsider has the most room, so only the grant keeps an unpinned job off it.
  const outsider = await peer("outsider", () => { throw new Error("A refused grant must not start the guest"); }, 8);
  await files.publish({ name: "fixtures", directory: root, mode: "ro", allow: [runner.key.id], ttlMs: 60_000 });

  const reader = membershipClient({ fabricName: "files", seed: seedAddress, access: authority.self }, direct);
  const pool = new EnrolledProviderPool(new ProviderRegistry({ client: reader }), reader, seedKey);
  const mounted = { isolation: "guest", command: "cat", args: ["/work/hello"], memoryMiB: 64, mounts: [{ export: "fixtures", at: "/work", mode: "ro" }] };
  const [served, refused, placed] = await pool.schedule([
    { ...mounted, where: { kind: "provider", id: runner.address.id } },
    { ...mounted, where: { kind: "provider", id: outsider.address.id } },
    { ...mounted, where: { kind: "any" } },
  ], { deadlineMs: 10_000 });
  assert.equal(served.outcome.status, "done", JSON.stringify(served));
  assert.equal(served.outcome.stdout, "hello\n");
  assert.equal(served.provider.id, runner.address.id);
  assert.equal(placed.outcome.status, "done", JSON.stringify(placed));
  assert.equal(placed.provider.id, runner.address.id);
  assert.equal(certificateReads, 4, "each mount connection extracts its TLS identity once");
  assert.deepEqual(runs, ["cat", "cat"]);
  assert.equal(refused.outcome.status, "refused");
  assert.equal(refused.provider, undefined);
  assert.equal(refused.outcome.reason.kind, "mount-denied");
  assert.equal(refused.outcome.reason.export, "fixtures");
  assert.match(refused.outcome.reason.why, /^outsider may not mount fixtures\. fixtures may be mounted by seed, runner\.$/);

  const [nowhere] = await pool.schedule([{ ...mounted, where: { kind: "any" } }], { deadlineMs: 10_000, providers: new Set([outsider.address.id]) });
  assert.equal(nowhere.outcome.status, "refused", JSON.stringify(nowhere));
  assert.equal(nowhere.provider, undefined);
  assert.equal(nowhere.outcome.reason.kind, "mount-denied");
  assert.match(nowhere.outcome.reason.why, /^No ready provider may mount fixtures\. fixtures may be mounted by seed, runner\.$/);
  assert.deepEqual(runs, ["cat", "cat"]);

  const route = files.route.bind(files);
  let delayGrants = false;
  const grantDisconnected = Promise.withResolvers();
  const releaseGrant = Promise.withResolvers();
  let holdExports;
  let grantRequests = 0;
  let heldExports = 0;
  files.route = async (request, response, pathname) => {
    if (pathname === "/v1/files/exports" && holdExports) {
      heldExports++;
      await holdExports;
    }
    if (pathname === "/v1/files/grants" && delayGrants) {
      grantRequests++;
      response.once("close", grantDisconnected.resolve);
      await releaseGrant.promise;
    }
    return route(request, response, pathname);
  };
  const deadlineWhy = result => result.outcome.status === "queued" && result.outcome.reason.some(item => item.why === "Queue deadline elapsed before admission");
  // The deadline has to outlast the steps that come before the held request, and their time depends on the machine's load.
  // On 2026-12-08 a fixed 400 ms elapsed before any grant request at a load average of 104. So the deadline doubles until
  // the held request is reached, and the bound on the wait is relative to the deadline that reached it.
  async function deadlineDuring(reached) {
    for (let deadlineMs = 400; ; deadlineMs *= 2) {
      const started = performance.now();
      const scheduled = pool.schedule([{ ...mounted, where: { kind: "any" } }], { deadlineMs });
      const winner = await Promise.race([scheduled.then(result => ({ result })), delay(deadlineMs + 800).then(() => ({}))]);
      const elapsed = performance.now() - started;
      if (!winner.result || reached() || deadlineMs >= 6_400) return { scheduled, result: winner.result, elapsed, deadlineMs };
    }
  }
  delayGrants = true;
  try {
    const { result, elapsed, deadlineMs } = await deadlineDuring(() => grantRequests >= 1);
    assert.ok(result, `mount grants held the queue open ${elapsed}ms, past its ${deadlineMs} ms deadline`);
    const [late] = result;
    assert.equal(late.outcome.status, "queued", JSON.stringify(late));
    assert.ok(deadlineWhy(late), JSON.stringify(late.outcome.reason));
    assert.ok(grantRequests >= 1, `the ${deadlineMs} ms queue deadline returned before a mount grant was requested`);
    assert.ok(elapsed < deadlineMs + 600, `mount grants stayed open for ${elapsed}ms with a ${deadlineMs} ms queue deadline`);
    await Promise.race([grantDisconnected.promise, delay(1_000).then(() => { throw new Error("Timed-out file grant kept its socket open"); })]);
    assert.deepEqual(runs, ["cat", "cat"]);
  } finally {
    releaseGrant.resolve();
    delayGrants = false;
  }
  assert.deepEqual(runs, ["cat", "cat"]);

  let releaseExports = () => {};
  holdExports = new Promise(resolve => { releaseExports = resolve; });
  let blockedPlacement;
  try {
    const { scheduled, result, elapsed, deadlineMs } = await deadlineDuring(() => heldExports >= 1);
    blockedPlacement = scheduled;
    assert.ok(result, `mount placement held the queue open ${elapsed}ms, past its ${deadlineMs} ms deadline`);
    assert.equal(result[0].outcome.status, "queued", JSON.stringify(result[0]));
    assert.ok(deadlineWhy(result[0]), JSON.stringify(result[0].outcome.reason));
    assert.ok(heldExports >= 1, `the ${deadlineMs} ms queue deadline returned before the export list was requested`);
    assert.ok(elapsed < deadlineMs + 600, `mount placement stayed open for ${elapsed}ms with a ${deadlineMs} ms queue deadline`);
    assert.deepEqual(runs, ["cat", "cat"]);
  } finally {
    releaseExports();
    holdExports = undefined;
  }
  await blockedPlacement;
  await delay(50);
  assert.deepEqual(runs, ["cat", "cat"]);

  // With every provider that may mount full, the job waits and the queue deadline says why each provider did not take it.
  runner.occupy();
  const [queued] = await pool.schedule([{ ...mounted, where: { kind: "any" } }], { deadlineMs: 750 });
  assert.equal(queued.outcome.status, "queued", JSON.stringify(queued));
  const why = name => queued.outcome.reason.find(item => item.name === name).why;
  assert.match(why("outsider"), /May not mount the job's exports/);
  assert.match(why("runner"), /0 free slots/);
  assert.match(why("seed"), /0 free slots/);
  assert.deepEqual(runs, ["cat", "cat"]);
});

test("installed fabric share under --allow OTHER serves the exporter too, in a batch and in fabric run --preset fleet", { timeout: 90_000, skip: unixSocketUnavailable || (built ? false : "needs a built checkout: run npm run build") }, async t => {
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
  const exporter = await membership.up("a", { work });
  const other = await membership.join("a", "b", { work: otherWork });
  const receipt = text => JSON.parse(text.match(/^fabric: receipt (.+)$/m)[1]);
  const native = await checkNative();
  const guest = await membership.call("a", "run", "--preset", "fleet", "--", "uname", "-s");
  assert.equal(guest.stdout, "Linux\n");
  const fleetReceipt = receipt(guest.stderr);
  assert.equal(fleetReceipt.backend.kind, native.available ? "native-vm" : "wasm", guest.stderr);
  if (native.available) assert.equal(fleetReceipt.backend.nativeLinuxImage, native.imageDigest);
  else assert.equal(fleetReceipt.fallback.why, native.reason, guest.stderr);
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
  assert.match(output, new RegExp(`Mount grants are issued to ${exporter}, ${other}\\.`));
  const digest = /^2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824\s+\/work\/hello$/m;
  const jobs = join(stage, "jobs");
  const line = (id, script) => JSON.stringify({
    command: "/bin/sh", args: ["-ec", script], memoryMiB: 128, where: { kind: "provider", id },
    mounts: [{ export: "fixtures", at: "/work", mode: "rw" }],
  });
  await writeFile(jobs, `${line(other, "sha256sum /work/hello && printf guest > /work/from-guest")}\n${line(exporter, "sha256sum /work/hello")}\n`);
  const batch = await membership.call("a", "batch", jobs, "--deadline", "60s", "--json");
  const [job, local] = batch.stdout.trim().split("\n").map(row => JSON.parse(row));
  assert.equal(job.outcome.status, "done", batch.stdout);
  assert.equal(job.outcome.exitCode, 0, job.outcome.stderr);
  assert.match(job.outcome.stdout, digest);
  assert.equal(job.provider.id, other);
  assert.deepEqual(job.outcome.receipt.transfers, [
    { kind: "job", protocol: "tls", links: [{ sender: "127.0.0.1", receiver: "127.0.0.1" }] },
    { kind: "mount", at: "/work", protocol: "tls", links: [{ sender: "127.0.0.1", receiver: "127.0.0.1" }] },
  ]);
  assert.equal(await readFile(join(shared, "from-guest"), "utf8"), "guest");
  assert.equal(local.outcome.status, "done", batch.stdout);
  assert.equal(local.outcome.exitCode, 0, local.outcome.stderr);
  assert.match(local.outcome.stdout, digest);
  assert.equal(local.provider.id, exporter);

  const run = await membership.call("a", "run", "--preset", "fleet", "--mount", "fixtures:/work:ro", "--", "sha256sum", "/work/hello");
  assert.match(run.stdout, digest, run.stderr);
  const mountedReceipt = receipt(run.stderr);
  assert.ok([exporter, other].includes(mountedReceipt.provider.id), run.stderr);
  assert.equal(mountedReceipt.backend.kind, "wasm");
  assert.deepEqual(mountedReceipt.fallback, { from: "native-vm", why: "A native-vm guest cannot mount a Fabric export yet" });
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
