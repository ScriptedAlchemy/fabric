import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, mkdir, readFile, readdir, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { openPeerMount } from "@fabric/client/peer-mount";
import { PeerSessions } from "@fabric/peer";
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
import { enrolledPool } from "../packages/cli/src/enrollment.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { mainModule as bin } from "../packages/cli/src/build-dir.ts";
import { busyboxRoot, cpioFile } from "./root-tar.mjs";
import { needsFederationBuild } from "./built-checkout.mjs";
import { guestArchitecture } from "@fabric/contract";
import { jobReceipt } from "./job-receipt.mjs";



const execute = promisify(execFile);
const direct = async address => address;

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
  const files = await createFileExports({
    exporter: seedKey.id,
    home: join(dir, "seed"),
    origin: () => seedAddress.url,
    liveMembers: async () => new Set([seedKey.id, ...authority.providers().map(provider => provider.id)]),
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
        schema: 1, id: key.id, name, host: createHash("sha256").update(key.id).digest("hex"), platform: process.platform, architecture: guestArchitecture(process.arch), workspaces: ["work"],
        release: { name: `fabric_${hash}`, publisher: key.id, version: "0.0.0", artifactManifest: hash },
        backends: [guestBackend], unavailable: [],
        limits: { cores: 1, capacitySlots: slots, maxGuestMemoryMiB: 128, maxSeconds: 10 },
      }),
      offer: () => ({ provider: key.id, freeCores: slots, freeSlots, freeMemoryMiB: 128 * slots, freeGuestBudgetMiB: 128 * slots, at: Date.now() }),
    });
    const server = await createWorkspaceServer({
      membership, providerId: key.id, name, workspaces: { work: dir }, cpus: slots, guestBackends: [guestBackend],
      memoryFloorMiB: 1024, readAvailableMemoryMiB: () => 1024 + 128 * slots,
      tls: { cert: key.cert, key: key.key, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" },
      startGuest,
    });
    const jobs = new PeerSessions({ key, localLinks: [], provider: key.id, admit: async () => true,
      handle: (session, frame, body, signal) => server.handlePeer(session, frame, body, signal) });
    server.on("upgrade", (request, socket, head) => { void jobs.accept(request, socket, head); });
    t.after(async () => {
      jobs.close();
      server.closeAllConnections();
      if (server.listening) await server[Symbol.asyncDispose]();
    });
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
      schema: 1, id: seedKey.id, name: "seed", host: createHash("sha256").update(seedKey.id).digest("hex"), platform: process.platform, architecture: guestArchitecture(process.arch), workspaces: ["work"],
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
  let admissions = 0;
  const receiving = new PeerSessions({ key: seedKey, localLinks: [], handle: files.handlePeer,
    admit: async () => { admissions++; return true; } });
  seed.on("upgrade", (request, socket, head) => { void receiving.accept(request, socket, head); });
  const outbound = key => new PeerSessions({ key, localLinks: [], handle: async () => ({}), admit: async () => false });
  const wrong = outbound(seedKey);
  let requester;
  t.after(async () => {
    wrong.close();
    requester?.close();
    receiving.close();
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
    requester ??= outbound(runner.key);
    await assert.rejects(openPeerMount(wrong, seedAddress, mount.grant, mount.grant, t.signal), /wrong recipient/);
    const fs = await openPeerMount(requester, seedAddress, mount.grant, mount.grant, t.signal);
    try {
      for (let i = 0; i < 2; i++) assert.equal((await fs.getattr("/hello")).size, 5);
      await assert.rejects(fs.create("/bad", 0o644), { code: "EROFS" });
    } finally { await fs.close(); }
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
  assert.equal(admissions, 2, "each requester reused its pinned session for the second mount");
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

  const registry = new ProviderRegistry({ client: reader });
  const list = registry.list.bind(registry);
  registry.list = () => list().filter(view => view.capabilities?.id !== seedKey.id);
  const owner = new EnrolledProviderPool(registry, reader, seedKey, seedAddress);
  const [local, denied] = await owner.schedule([runner, outsider].map(peer => ({
    ...mounted, where: { kind: "provider", id: peer.address.id },
  })), { localExports: new Set(["fixtures"]), deadlineMs: 10_000 });
  assert.equal(local.outcome.status, "done", JSON.stringify(local));
  assert.equal(local.outcome.stdout, "hello\n");
  assert.equal(denied.outcome.status, "refused");
  assert.equal(denied.outcome.reason.kind, "mount-denied");
  assert.deepEqual(runs, ["cat", "cat", "cat"]);

  let attempts = 0;
  files.route = async (request, response, path) => {
    if (path === "/v1/files/grants") {
      attempts++;
      if (attempts === 1) {
        await once(response, "close");
        return true;
      }
      if (attempts === 2) {
        response.destroy();
        return true;
      }
    }
    return route(request, response, path);
  };
  const [recovered] = await owner.schedule([{ ...mounted, where: { kind: "provider", id: runner.address.id } }],
    { localExports: new Set(["fixtures"]), signal: t.signal });
  assert.equal(recovered.outcome.status, "done", JSON.stringify(recovered));
  assert.equal(recovered.provider.id, runner.address.id);
  assert.equal(attempts, 3, JSON.stringify(recovered.refusals));
  // The pool retains only the latest pre-dispatch failure for this provider.
  assert.deepEqual(recovered.refusals.map(({ state, why }) => [state, why]), [
    ["pre-dispatch", `Connection reset while requesting a grant for fixtures from ${seedAddress.url} (ECONNRESET)`],
  ]);
  assert.deepEqual(runs, ["cat", "cat", "cat", "cat"]);
  files.route = route;

  // With every provider that may mount full, the job waits and the queue deadline says why each provider did not take it.
  runner.occupy();
  const [queued] = await pool.schedule([{ ...mounted, where: { kind: "any" } }], { deadlineMs: 750 });
  assert.equal(queued.outcome.status, "queued", JSON.stringify(queued));
  const why = name => queued.outcome.reason.find(item => item.name === name).why;
  assert.match(why("outsider"), /May not mount the job's exports/);
  assert.match(why("runner"), /0 free slots/);
  assert.match(why("seed"), /0 free slots/);
  assert.deepEqual(runs, ["cat", "cat", "cat", "cat"]);
});

test("installed fabric share under --allow OTHER serves the exporter too, in a batch and in fabric run --preset fleet", { skip: unixSocketUnavailable || needsFederationBuild }, async t => {
  const stage = await mkdtemp(join(tmpdir(), "fabric-share-cli-"));
  const shared = join(stage, "shared");
  const work = join(stage, "work");
  await mkdir(shared);
  await mkdir(work);
  await writeFile(join(shared, "hello"), "hello");
  const membership = localMembership(stage, t.signal);
  let share;
  t.after(async () => {
    share?.child.kill("SIGTERM");
    await share?.closed.catch(() => {});
    await membership.close();
    await rm(stage, { recursive: true, force: true });
  });
  const otherWork = join(stage, "other");
  await mkdir(otherWork);
  const exporter = await membership.up("a", { work });
  const other = await membership.join("a", "b", { work: otherWork });
  const receipt = text => jobReceipt(membership.home("a"), text);
  const native = await checkNative();
  const guest = await membership.call("a", "run", "--no-project", "--preset", "fleet", "--", "uname", "-s");
  assert.equal(guest.stdout, "Linux\n");
  const fleetReceipt = receipt(guest.stderr);
  assert.equal(fleetReceipt.backend.kind, native.available ? "native-vm" : "wasm", guest.stderr);
  if (native.available) assert.equal(fleetReceipt.backend.nativeLinuxImage, native.imageDigest);
  else assert.equal(fleetReceipt.fallback.why, native.reason, guest.stderr);
  t.diagnostic(guest.stderr.trim());

  const child = spawn(process.execPath, [bin, "share", shared, "--as", "fixtures", "--allow", other, "--mode", "rw", "--ttl", "10m"], {
    env: { ...process.env, FABRIC_HOME: membership.home("a") }, stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  void closed.catch(() => {});
  share = { child, closed };
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  const publication = (async () => {
    for await (const line of lines) if (line.startsWith("Mount grants are issued to ")) return line;
  })();
  try {
    const output = await Promise.race([publication, closed.then(() => undefined)]);
    if (!output) {
      const [code, signal] = await closed;
      throw new Error(`fabric share closed with ${code ?? signal}. ${stderr}`);
    }
    assert.match(output, new RegExp(`Mount grants are issued to ${exporter}, ${other}\\.`));
  } finally {
    lines.close();
    child.stdout.resume();
  }
  const digest = /^2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824\s+\/work\/hello$/m;
  const jobs = join(stage, "jobs");
  const line = (id, script) => JSON.stringify({
    command: "/bin/sh", args: ["-ec", script], backend: "wasm", memoryMiB: 128, where: { kind: "provider", id },
    mounts: [{ export: "fixtures", at: "/work", mode: "rw" }],
  });
  await writeFile(jobs, `${line(other, "sha256sum /work/hello && printf guest > /work/from-guest")}\n${line(exporter, "sha256sum /work/hello")}\n`);
  const batch = await membership.call("a", "batch", jobs, "--deadline", "60s", "--json");
  const [job, local] = batch.stdout.trim().split("\n").map(row => JSON.parse(row));
  assert.equal(job.outcome.status, "done", batch.stdout);
  assert.equal(job.outcome.exitCode, 0, job.outcome.stderr);
  assert.equal(job.outcome.receipt.backend.kind, "wasm");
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
  assert.deepEqual(local.outcome.receipt.transfers.map(transfer => transfer.kind), ["job"]);

  const run = await membership.call("a", "run", "--preset", "fleet", "--mount", "fixtures:/work:ro", "--", "sha256sum", "/work/hello");
  assert.match(run.stdout, digest, run.stderr);
  const mountedReceipt = receipt(run.stderr);
  assert.ok([exporter, other].includes(mountedReceipt.provider.id), run.stderr);
  assert.equal(mountedReceipt.backend.kind, native.available ? "native-vm" : "wasm");
  assert.equal(mountedReceipt.fallback?.why, native.available ? undefined : native.reason);

  await t.test("two native guests reopen each other's completed writes, enforce read-only access and release cancelled mounts", {
    skip: native.available ? false : native.reason,
  }, async t => {
    const pool = await enrolledPool(membership.home("a"));
    const size = 3 * 1024 * 1024;
    const payload = byte => Buffer.alloc(size, byte);
    const hash = bytes => createHash("sha256").update(bytes).digest("hex");
    const file = join(shared, "coherence");
    await writeFile(file, payload(48));
    const nativeJob = (id, script, mode = "rw") => ({
      isolation: "guest", command: "/bin/sh", args: ["-ec", script], backend: "native-vm", memoryMiB: 512,
      where: { kind: "provider", id }, mounts: [{ export: "fixtures", at: "/work", mode }],
    });
    const msize = native.hypervisor === "vz" ? 65_535 : 1_048_576;
    const prepare = `grep -q ' /work 9p .*msize=${msize},' /proc/mounts; sha256sum /work/coherence;
      wait_for() { while [ ! -e "/work/$1" ]; do sleep .01; done; }`;
    const write = (byte, marker) => `dd if=/dev/zero bs=1M count=3 2>/dev/null | tr '\\000' '${byte}' > /work/coherence; touch /work/${marker}`;
    const coherent = await pool.schedule([
      nativeJob(exporter, `${prepare}; wait_for b-ready; ${write("A", "a-wrote")}; wait_for b-wrote; sha256sum /work/coherence`),
      nativeJob(other, `${prepare}; touch /work/b-ready; wait_for a-wrote; sha256sum /work/coherence; ${write("B", "b-wrote")}`),
    ], { signal: t.signal });
    for (const [index, job] of coherent.entries()) {
      assert.equal(job.provider?.id, [exporter, other][index], JSON.stringify(job));
      assert.equal(job.outcome.status, "done", JSON.stringify(job));
      assert.equal(job.outcome.exitCode, 0, job.outcome.stderr);
      assert.equal(job.outcome.receipt.backend.kind, "native-vm");
      assert.deepEqual(job.outcome.receipt.transfers.map(transfer => transfer.kind), index === 0 ? ["job"] : ["job", "mount"]);
      assert.deepEqual(job.outcome.stdout.trim().split("\n").map(line => line.split(" ")[0]),
        [hash(payload(48)), hash(payload(index === 0 ? 66 : 65))]);
    }
    assert.equal(hash(await readFile(file)), hash(payload(66)));

    const readJob = nativeJob(other, "cmp /work/coherence /again/coherence; printf bad > /work/coherence", "ro");
    readJob.mounts.push({ export: "fixtures", at: "/again", mode: "ro" });
    const [readOnly] = await pool.schedule([readJob], { signal: t.signal });
    assert.equal(readOnly.outcome.status, "done", JSON.stringify(readOnly));
    assert.notEqual(readOnly.outcome.exitCode, 0);
    assert.match(readOnly.outcome.stderr, /read-only file system/i);
    assert.deepEqual(readOnly.outcome.receipt.transfers.flatMap(transfer => transfer.at ?? []), ["/work", "/again"]);
    assert.equal(hash(await readFile(file)), hash(payload(66)));

    const archive = join(stage, "root.tar");
    const initramfs = gunzipSync(await readFile(join(native.imageDir, "initramfs.cpio.gz")));
    await writeFile(archive, busyboxRoot(cpioFile(initramfs, "bin/busybox")));
    const rooted = await membership.call("a", "run", "--no-project", "--preset", "fleet", "--root", archive, "--mount", "fixtures:/work/export:ro", "--",
      "/bin/sh", "-ec", "tool; /bin/busybox sha256sum /work/export/hello");
    assert.equal(rooted.stdout.split("\n")[0], "tool ran", rooted.stderr);
    assert.match(rooted.stdout, /2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824  \/work\/export\/hello/);
    const rootedReceipt = receipt(rooted.stderr);
    assert.deepEqual(rootedReceipt.transfers.map(transfer => transfer.kind), rootedReceipt.provider.id === exporter
      ? ["job", "root"] : ["job", "root", "mount"]);

    const descriptors = process.platform === "linux" ? `/proc/${membership.pid("a")}/fd` : undefined;
    const countOpenFiles = async () => {
      const paths = await Promise.all((await readdir(descriptors)).map(fd => readlink(join(descriptors, fd)).catch(() => undefined)));
      return paths.filter(path => path === file).length;
    };
    const abort = new AbortController();
    const opened = Promise.withResolvers();
    const reason = new Error("cancel mounted native job");
    const pending = pool.schedule([nativeJob(other, "exec 9</work/coherence; echo held; exec sleep 60")], {
      signal: AbortSignal.any([t.signal, abort.signal]),
      onEvent(_index, event) { if (event.type === "output" && event.stream === "stdout") opened.resolve(); },
    });
    try {
      await Promise.race([opened.promise, pending.then(result => assert.fail(JSON.stringify(result)))]);
      if (descriptors) assert.equal(await countOpenFiles(), 1);
    } finally {
      abort.abort(reason);
      await assert.rejects(pending, error => error === reason);
    }
    for (;;) {
      await pool.registry.refresh();
      const runner = pool.registry.list().find(view => view.capabilities?.id === other);
      if (runner.offer.freeSlots === runner.capabilities.limits.capacitySlots) break;
      await delay(25, undefined, { signal: t.signal });
    }
    if (descriptors) assert.equal(await countOpenFiles(), 0);
  });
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
