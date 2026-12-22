import "./private-home.mjs";
import assert from "node:assert/strict";
import { createHash, randomFillSync, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp, { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mainModule as bin } from "../packages/cli/src/build-dir.ts";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { guestRootHeader, parseRootRdmaFrame, parseRootRdmaRequest, rootRdmaHeader } from "@fabric/contract";
import { resolveNative } from "@fabric/guest/native";
import { detectRdma, listenRdmaProbes, probeTransports, rootRdmaPinnedMiB, startRootRdma } from "@fabric/guest/rdma";
import { diskBacking } from "@fabric/guest/disk-backing";
import { openWorkDisks, releaseWorkDisk, WorkDiskRefused } from "@fabric/guest/work-disk";
import { openGuestRoots } from "@fabric/provider/guest-roots";
import { stageGuestRoot } from "../packages/client/src/guest-root-upload.ts";
import { federationDirectory } from "./built-checkout.mjs";
import { events, providerFixture, wasmBackend } from "./provider-fixture.mjs";

const identity = "a".repeat(64);
const archive = { sha256: identity, archiveBytes: 16, imageBytes: 4096 };
const interfaces = [
  { address: "10.80.0.1", prefix: 30, mbps: 100_000, roce: "mlx5_0" },
  { address: "10.80.0.5", prefix: 30, mbps: 100_000, roce: "mlx5_0" },
];
const temporaryDirectory = await fsp.realpath(tmpdir());
const links = [{ sender: "10.80.0.2", receiver: "10.80.0.1" }];
const nativeBackend = { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: identity };
const MiB = 2 ** 20, GiB = 2 ** 30, chunk = 8 * MiB;

async function storeWithStandInHelper(t, { seed = [], seedBytes = archive.imageBytes, cap = archive.imageBytes * 2, log, freeBytes, workDisks } = {}) {
  const directory = await mkdtemp(join(temporaryDirectory, "fabric-root-reclaim-"));
  const storage = join(directory, "store");
  const helper = join(directory, "helper.mjs");
  const mode = join(directory, "mode");
  let roots;
  t.after(async () => {
    try { await roots?.settled(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  await fsp.mkdir(storage);
  await Promise.all(seed.map(digest => writeFile(join(storage, digest), Buffer.alloc(seedBytes))));
  await writeFile(mode, "ok");
  await writeFile(helper, `#!${process.execPath}
import { ftruncateSync, readFileSync, writeFileSync } from "node:fs";
readFileSync(0);
const [,,, descriptor, bytes] = process.argv;
const fd = Number(descriptor);
const mode = readFileSync(${JSON.stringify(mode)}, "utf8");
process.stdout.write("READY 31337\\n");
if (mode === "sparse") {
  ftruncateSync(fd, Number(bytes));
} else writeFileSync(fd, Buffer.alloc(Number(bytes) - (mode === "short" ? 1 : 0), 7));
if (mode === "sync") {
  process.stderr.write("fabric-rdma: could not sync the verified stripe to disk\\n");
  process.exitCode = 1;
} else process.stdout.write("OK 0\\n");
`, { mode: 0o700 });
  roots = await openGuestRoots(storage, {}, {
    cap, floor: 0, log, workDisks, rdma: { helper: { path: helper, interfaces }, nativeDigest: identity }, ...(freeBytes && { freeBytes: () => freeBytes(directory) }),
  });
  const { builder } = roots.offer().rdma;
  return { directory, storage, roots, mode, stage: (root, job, member, connect = () => {}, headroomMiB = 100) =>
    roots.stageRdma({ links, builder }, root, job, member, t.signal, headroomMiB, 0, connect) };
}

test("RDMA root staging validates endpoints and wire frames", () => {
  for (const bad of [[], [...links, ...links], [{ ...links[0], sender: "127.0.0.1" }]]) {
    assert.equal(parseRootRdmaRequest(JSON.stringify({ links: bad })).ok, false);
  }
  assert.equal(parseRootRdmaRequest(JSON.stringify({ links, builder: identity })).ok, true);
  assert.equal(parseRootRdmaFrame(JSON.stringify({ status: "connect", ports: [65536], secret: identity })).ok, false);
  assert.equal(parseRootRdmaFrame(JSON.stringify({ status: "connect", ports: [1234], secret: "weak" })).ok, false);
});

test("root staging reclaims idle images without evicting leased images", async t => {
  const idle = "b".repeat(64);
  const active = "c".repeat(64);
  const logs = [];
  const { directory, storage, roots, stage } = await storeWithStandInHelper(t, { seed: [idle, active], log: message => logs.push(message) });
  const provider = await providerFixture(t, {
    directory, roots,
    guestBackends: [wasmBackend, nativeBackend],
    startGuest: () => assert.fail("a stale root offer must not start a guest"),
  });
  const member = provider.key.id;
  const lease = roots.acquire(active, randomUUID(), member);
  assert.ok(lease);
  await using held = lease;
  assert.equal(roots.offer().stagingBytes, archive.imageBytes);
  const job = randomUUID();
  const result = await stage(archive, job, member, () => {
    assert.equal(roots.has(idle), false, "the stale offer is retired before the transfer");
    assert.equal(roots.acquire(idle, randomUUID(), member), undefined);
    assert.equal(roots.has(active), true);
    assert.equal(roots.offer().stagingBytes, 0, "an active staging operation is exclusive");
  });
  assert.ok(typeof result === "object" && "transferMs" in result, JSON.stringify(result));
  const stale = await provider.submit({ root: { ...archive, sha256: idle } });
  assert.equal(stale.status, 409);
  assert.equal(stale.refusal.name, "RootMissing");
  assert.deepEqual(await readFile(held.image), Buffer.alloc(archive.imageBytes));
  assert.ok(logs.some(message => message.includes(`reclaimed ${archive.imageBytes} bytes`)));
  assert.equal(roots.offer().stagingBytes, 0, "staging ownership and the active lease protect the full cache");
  await using staged = roots.acquire(archive.sha256, job, member);
  assert.equal(staged.receipt.cache, "miss");
  await roots.settled();
  assert.deepEqual((await readdir(storage)).sort(), [archive.sha256, active].sort());
});

test("a root upload in flight counts against a guest's work disk, and a work disk may take the place of idle roots", async t => {
  const idle = "b".repeat(64);
  const active = "c".repeat(64);
  const { storage, roots, mode } = await storeWithStandInHelper(t, { seed: [idle, active], cap: archive.imageBytes * 5 });
  const member = "m".repeat(32);
  const { builder } = roots.offer().rdma;
  const stage = (signal, connect = () => {}) => roots.stageRdma({ links, builder }, archive, randomUUID(), member, signal, 100, 0, connect);
  await using held = roots.acquire(active, randomUUID(), member);
  assert.equal(roots.pendingBytes(), 0);

  const { mkdir } = fsp;
  let entered = Promise.withResolvers(), proceed = Promise.withResolvers();
  t.mock.method(fsp, "mkdir", async (path, ...args) => {
    if (path === join(storage, `.upload-${process.pid}`)) {
      entered.resolve();
      await proceed.promise;
    }
    return mkdir(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const cancelled = new AbortController();
  const abandoned = stage(cancelled.signal);
  await entered.promise;
  assert.equal(roots.pendingBytes(), archive.imageBytes, "the upload's bytes are promised before it yields");
  cancelled.abort(new Error("cancelled by the test"));
  proceed.resolve();
  await assert.rejects(abandoned, /cancelled by the test/);
  assert.equal(roots.pendingBytes(), 0);

  entered = Promise.withResolvers();
  proceed = Promise.withResolvers();
  await writeFile(mode, "sparse");
  const { renameSync } = fs;
  const atPublication = [];
  const published = new AbortController();
  t.mock.method(fs, "renameSync", (from, to) => {
    atPublication.push(roots.pendingBytes());
    renameSync(from, to);
    queueMicrotask(() => published.abort(new Error("cancelled after publication")));
  });
  syncBuiltinESMExports();
  let during;
  const staging = stage(published.signal, () => {
    assert.throws(() => roots.pendingBytes(), { code: "EIO" }, "an unreadable owned upload file is an error");
    fs.lstatSync.mock.restore();
    syncBuiltinESMExports();
    during = roots.pendingBytes();
  });
  await entered.promise;
  assert.equal(roots.pendingBytes(roots.filesystem), archive.imageBytes);
  assert.equal(roots.pendingBytes(roots.filesystem + 1n), 0, "a work disk on another filesystem owes this store nothing");
  const { lstatSync } = fs;
  t.mock.method(fs, "lstatSync", (path, ...args) => {
    if (String(path).startsWith(join(storage, ".upload"))) throw diskError();
    return lstatSync(path, ...args);
  });
  syncBuiltinESMExports();
  assert.equal(roots.pendingBytes(), archive.imageBytes);
  proceed.resolve();
  const result = await staging;
  assert.ok(typeof result === "object" && "transferMs" in result, JSON.stringify(result));
  assert.ok(published.signal.aborted);
  assert.equal(roots.has(archive.sha256), true, "cancellation after the rename leaves a reusable published root");
  assert.equal(during, archive.imageBytes, "bytes that have not arrived stay promised while the image is received");
  assert.deepEqual(atPublication, [archive.imageBytes], "and until it is published");
  assert.equal(roots.pendingBytes(), 0);

  await writeFile(mode, "ok");
  const whole = { ...archive, sha256: "d".repeat(64) };
  const complete = await roots.stageRdma({ links, builder }, whole, randomUUID(), member, t.signal, 100, 0, () => {});
  assert.ok(typeof complete === "object" && "transferMs" in complete, JSON.stringify(complete));
  assert.deepEqual(atPublication, [archive.imageBytes, 0], "an image whose every block has arrived is owed nothing more, so its space is not counted twice");

  assert.equal(roots.reclaimableBytes(roots.filesystem + 1n), 0);
  assert.equal(roots.reclaimableBytes(roots.filesystem), (await stat(join(storage, idle))).blocks * 512);
  await roots.reclaimDisk(Number.MAX_SAFE_INTEGER, t.signal, roots.filesystem + 1n);
  assert.equal(roots.has(idle), true, "a work disk on another filesystem gains nothing from this store's images");
  await roots.reclaimDisk(Number.MAX_SAFE_INTEGER, t.signal);
  assert.equal(roots.has(idle), false);
  assert.equal(roots.has(active), true);
  assert.equal(roots.has(archive.sha256), true);
  assert.equal(roots.has(whole.sha256), true);
  assert.deepEqual((await readdir(storage)).sort(), [archive.sha256, whole.sha256, active].sort());
  assert.deepEqual(await readFile(held.image), Buffer.alloc(archive.imageBytes));
});

test("an upload cancelled before publication leaves its digest unpublished", async t => {
  const { roots, storage } = await storeWithStandInHelper(t);
  const abort = new AbortController();
  const { builder } = roots.offer().rdma;
  const job = randomUUID(), member = "m".repeat(32);
  const stage = roots.stageRdma({ links, builder }, archive, job, member, abort.signal, 100, 0,
    () => abort.abort(new Error("cancelled before publication")));
  await assert.rejects(stage, /cancelled before publication/);
  assert.equal(roots.pendingBytes(), 0);
  assert.equal(roots.acquire(archive.sha256, job, member), undefined);
  assert.deepEqual(await readdir(storage), []);
});

async function workDisksUnsupported() {
  if (process.platform !== "linux") return "needs a Linux host, where a work disk is allocated with fallocate and formatted with mkfs.ext4";
  const directory = await mkdtemp(join(temporaryDirectory, "fabric-root-work-probe-"));
  try {
    await openWorkDisks(directory);
    return false;
  } catch (error) {
    return `needs fallocate, mkfs.ext4 and a temporary directory on ext4 or XFS: ${error.message}`;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("a work disk and a root upload on one filesystem share its free space in either order, and a work disk takes an idle root's place", {
  skip: await workDisksUnsupported(),
}, async t => {
  const diskMiB = 16, disk = diskMiB * MiB, image = { ...archive, imageBytes: 24 * MiB };
  const idle = "b".repeat(64);
  const allocated = directory => !fs.existsSync(directory) ? 0 : fs.readdirSync(directory, { recursive: true }).reduce((sum, name) => {
    const info = fs.statSync(join(directory, name), { throwIfNoEntry: false });
    return sum + (info?.isFile() ? info.blocks * 512 : 0);
  }, 0);
  const capacity = image.imageBytes + 2 * disk - 1;
  const free = directory => capacity - allocated(join(directory, "store")) - allocated(join(directory, "work-disks"));
  const { directory, storage, roots } = await storeWithStandInHelper(t, { seed: [idle], seedBytes: image.imageBytes, cap: GiB, freeBytes: free });
  const disks = await openWorkDisks(join(directory, "work-disks"), { floorBytes: 0, freeBytes: () => free(directory),
    pendingBytes: filesystem => roots.pendingBytes(filesystem), reclaim: (bytes, signal, filesystem) => roots.reclaimDisk(bytes, signal, filesystem) });
  const justUnder = (bytes, reading) => reading < bytes && reading > bytes - MiB;
  const member = "m".repeat(32);
  const { builder } = roots.offer().rdma;
  const stage = signal => roots.stageRdma({ links, builder }, image, randomUUID(), member, signal, 100, 0, () => {});

  const first = await disks.allocate(diskMiB, t.signal);
  assert.equal(roots.has(idle), true, "the first disk fits beside the idle root");
  const second = await disks.allocate(diskMiB, t.signal);
  assert.equal(roots.has(idle), false, "the second takes the idle root's place");
  assert.deepEqual(await readdir(storage), []);

  const refused = /^Root staging needs 25165824 bytes of disk space, with (\d+) available/.exec(await stage(t.signal));
  assert.ok(refused && justUnder(image.imageBytes, Number(refused[1])), `an upload is refused the space two work disks hold: ${refused}`);
  await releaseWorkDisk(second);
  await releaseWorkDisk(first);

  const { mkdir } = fsp;
  const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
  t.mock.method(fsp, "mkdir", async (path, ...args) => {
    if (path === join(storage, `.upload-${process.pid}`)) {
      entered.resolve();
      await proceed.promise;
    }
    return mkdir(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const cancelled = new AbortController();
  const upload = stage(cancelled.signal);
  await entered.promise;
  const third = await disks.allocate(diskMiB, t.signal);
  await assert.rejects(disks.allocate(diskMiB, t.signal), error => error instanceof WorkDiskRefused && justUnder(disk, error.availableBytes),
    "a second disk is refused the space the admitted upload was promised, before a byte of it has arrived");
  assert.deepEqual(await readdir(join(directory, "work-disks")), [third.path.slice(join(directory, "work-disks").length + 1)]);
  cancelled.abort(new Error("cancelled by the test"));
  proceed.resolve();
  await assert.rejects(upload, /cancelled by the test/);
  await releaseWorkDisk(await disks.allocate(diskMiB, t.signal));
  await releaseWorkDisk(third);
});

test("a root store that is a link into memory is refused, and a linked image in a store on disk is not offered", {
  skip: process.platform === "linux" ? false : "needs /dev/shm",
}, async t => {
  const directory = await mkdtemp(join(temporaryDirectory, "fabric-root-backing-"));
  const memory = await mkdtemp("/dev/shm/fabric-root-backing-");
  t.after(() => Promise.all([directory, memory].map(path => rm(path, { recursive: true, force: true }))));
  await fsp.symlink(memory, join(directory, "alias"));
  await fsp.mkdir(join(memory, ".upload"));
  await writeFile(join(memory, ".upload", "root.img"), "another store's upload");
  await assert.rejects(openGuestRoots(join(directory, "alias"), {}, { floor: 0, rdma: { helper: { path: "/nonexistent", interfaces }, nativeDigest: identity } }),
    { name: "DiskBackingError", message: /is on tmpfs/ });
  assert.deepEqual(await readdir(join(memory, ".upload")), ["root.img"], "a refused store is neither written nor cleaned: no route can stage into it");
  await rm(join(memory, ".upload"), { recursive: true });

  const storage = join(directory, "store");
  const linked = "d".repeat(64), kept = "e".repeat(64);
  await fsp.mkdir(storage);
  await writeFile(join(memory, linked), Buffer.alloc(archive.imageBytes));
  await fsp.symlink(join(memory, linked), join(storage, linked));
  await writeFile(join(storage, kept), Buffer.alloc(archive.imageBytes));
  const roots = await openGuestRoots(storage, {}, { floor: 0 });
  t.after(() => roots.settled());
  assert.deepEqual(roots.offer().cached, [kept]);
  assert.equal(roots.acquire(linked, randomUUID(), "m".repeat(32)), undefined);
});

test("a provider ignores an individually mounted foreign file and stops offering a substituted root", async t => {
  const directory = await diskDirectory(t, "fabric-root-mounted-");
  const foreign = "b".repeat(64), kept = "c".repeat(64);
  const mounted = join(directory, foreign), original = join(directory, kept);
  const replacement = join(directory, "other.img");
  await Promise.all([mounted, original, replacement].map(path => writeFile(path, Buffer.alloc(archive.imageBytes, 7))));
  const realLstat = fsp.lstat;
  t.mock.method(fsp, "lstat", async (path, ...args) => {
    const info = await realLstat(path, ...args);
    if (path === mounted) info.dev += 1n;
    return info;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const roots = await openGuestRoots(directory, {}, { floor: 0 });
  assert.deepEqual(roots.offer().cached, [kept]);
  fs.renameSync(replacement, original);
  assert.equal(roots.acquire(kept, randomUUID(), "m".repeat(32)), undefined);
  await roots.reclaimDisk(Number.MAX_SAFE_INTEGER, t.signal);
  assert.deepEqual((await readdir(directory)).sort(), [foreign, kept]);
});

test("unrelated blocks at the publication name never pay for a TLS or image upload", { skip: await workDisksUnsupported() }, async t => {
  const image = { ...archive, archiveBytes: 2048, imageBytes: 24 * MiB };
  const capacity = image.imageBytes + 16 * MiB - MiB / 2;
  const workDisks = await openWorkDisks(await diskDirectory(t, "fabric-builder-"), { floorBytes: 0 });
  const { directory, storage, roots } = await storeWithStandInHelper(t, { cap: GiB, freeBytes: () => capacity, workDisks });
  const other = join(directory, "unrelated.img"), published = join(storage, image.sha256);
  const data = Buffer.alloc(MiB, 7);
  await writeFile(other, data);
  await fsp.symlink(other, published);
  const disks = await openWorkDisks(join(directory, "work-disks"), { floorBytes: 0,
    freeBytes: () => capacity, pendingBytes: fs => roots.pendingBytes(fs) });
  const member = "m".repeat(32), job = randomUUID();
  const realMkdir = fsp.mkdir;
  const { builder } = roots.offer().rdma;
  for (const kind of ["TLS archive", "RDMA image"]) {
    const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
    t.mock.method(fsp, "mkdir", async (path, ...args) => {
      if (path === join(storage, `.upload-${process.pid}`)) {
        entered.resolve();
        await proceed.promise;
      }
      return realMkdir(path, ...args);
    });
    syncBuiltinESMExports();
    const stop = new AbortController();
    const stage = kind === "TLS archive"
      ? roots.stage(Object.assign(new Readable({ read() {} }), { socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" } }),
        image, job, member, stop.signal, () => {})
      : roots.stageRdma({ links, builder }, image, job, member, stop.signal, 100, 0, () => {});
    await Promise.race([entered.promise, stage.then(result => assert.fail(`${kind} ended before staging: ${JSON.stringify(result)}`))]);
    try {
      assert.equal(roots.pendingBytes(), image.imageBytes + (kind === "TLS archive" ? image.archiveBytes : 0), kind);
      await assert.rejects(async () => {
        await releaseWorkDisk(await disks.allocate(16, t.signal));
      }, WorkDiskRefused, kind);
    } finally {
      stop.abort();
      proceed.resolve();
      await assert.rejects(stage, { name: "AbortError" });
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(roots.pendingBytes(), 0);
    assert.deepEqual(await readdir(storage), [image.sha256]);
    assert.deepEqual(await readFile(other), data);
  }
});

test("an archive must reserve its builder disk before either transport accepts bytes", async t => {
  const allocations = [];
  const { roots, directory } = await storeWithStandInHelper(t, { cap: GiB, workDisks: { async allocate(mib) {
    allocations.push([mib, roots.pendingBytes()]);
    throw new WorkDiskRefused(mib * MiB, 0);
  } } });
  const provider = await providerFixture(t, { directory, roots, guestBackends: [wasmBackend, nativeBackend],
    limits: { maxMemoryMiB: 2048, memoryBudgetMiB: 4096 } });
  const root = { ...archive, archiveBytes: 2048 };
  const refused = [];
  for (const rdma of [[], [{ request: { links }, async send() { refused.push("RDMA connect"); return { transferMs: 0 }; } }]]) {
    const staged = await stageGuestRoot(provider.address, provider.token, randomUUID(), root, () => {
      refused.push("TLS body");
      return Readable.from([Buffer.alloc(root.archiveBytes)]);
    }, t.signal, rdma);
    assert.equal(staged.status, "busy", JSON.stringify(staged));
    assert.match(staged.reason, /work disk needs 67108864 bytes/);
  }
  assert.deepEqual(refused, []);
  assert.deepEqual(allocations, [[64, root.archiveBytes + root.imageBytes], [64, root.archiveBytes + root.imageBytes]]);
  assert.equal(roots.pendingBytes(), 0);
  const job = randomUUID();
  const result = await roots.stageRdma({ links, builder: roots.offer().rdma.builder }, root, job, provider.key.id, t.signal, 100, 0, () => {});
  assert.ok("transferMs" in result, JSON.stringify(result));
  await using lease = roots.acquire(root.sha256, job, provider.key.id);
  assert.equal(lease.receipt.cache, "miss");
  assert.equal(allocations.length, 2);
});

test("the archive's builder disk is released when the submitter cancels after admission", { skip: await workDisksUnsupported() }, async t => {
  const stop = new AbortController();
  let disks, reserved;
  const { directory, storage, roots } = await storeWithStandInHelper(t, { cap: GiB, workDisks: {
    async allocate(mib, signal) {
      assert.equal(roots.pendingBytes(), archive.archiveBytes + archive.imageBytes);
      reserved = await disks.allocate(mib, signal);
      return reserved;
    },
  } });
  disks = await openWorkDisks(join(directory, "builder-disks"), { floorBytes: 0,
    pendingBytes: filesystem => roots.pendingBytes(filesystem) });
  const body = Object.assign(new Readable({ read() {} }), { socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" } });
  await assert.rejects(roots.stage(body, archive, randomUUID(), "m".repeat(32), stop.signal, () => {
    assert.ok(fs.existsSync(reserved.path));
    assert.equal(roots.pendingBytes(), archive.archiveBytes + archive.imageBytes);
    stop.abort();
  }), { name: "AbortError" });
  assert.deepEqual(await readdir(disks.directory), []);
  assert.deepEqual(await readdir(storage), []);
  assert.equal(roots.pendingBytes(), 0);
});

test("a work disk that cannot be unlinked still frees its job's slot and its root lease", {
  skip: process.getuid?.() === 0 && "root unlinks anything",
}, async t => {
  const { directory, roots, stage } = await storeWithStandInHelper(t);
  const disks = join(directory, "work-disks");
  await fsp.mkdir(disks);
  const warnings = [];
  const warned = warning => warnings.push(warning);
  process.on("warning", warned);
  t.after(() => process.off("warning", warned));
  let seen;
  const provider = await providerFixture(t, {
    directory, roots, guestBackends: [wasmBackend, nativeBackend], limits: { concurrency: 1 },
    workDisks: { async allocate() {
      const disk = { path: join(disks, `${randomUUID()}.img`), bytes: 4096, filesystem: { madeBy: "guest" } };
      await writeFile(disk.path, Buffer.alloc(disk.bytes));
      await fsp.chmod(disks, 0o500);
      return disk;
    } },
    startGuest(job) {
      seen = job;
      return { backend: nativeBackend };
    },
  });
  const member = provider.key.id, job = randomUUID();
  assert.ok("transferMs" in await stage(archive, job, member));
  try {
    const ran = await provider.submit({ root: archive }, { id: job });
    assert.equal(ran.status, 200);
    assert.equal((await events(ran)).at(-1).status, "done");
    assert.equal(seen.root.image.length > 0, true);
    while (provider.server.freeSlots() !== 1) await nextTurn();
    while (!warnings.length) await nextTurn();
    assert.match(warnings[0].message, /Could not remove the work disk/);
    assert.equal((await readdir(disks)).length, 1, "the file stays, counted as used space, until its owner exits");
  } finally {
    await fsp.chmod(disks, 0o700);
  }
  await roots.settled();
  assert.equal(await roots.discard(archive.sha256, job, member), true);
});

function diskError() {
  return Object.assign(new Error("injected root store failure"), { code: "EIO" });
}

test("a restarted provider removes an interrupted upload and leaves every other file in its store", async t => {
  const directory = await mkdtemp(join(temporaryDirectory, "fabric-root-restart-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storage = join(directory, "store");
  const kept = "b".repeat(64);
  await fsp.mkdir(join(storage, ".upload"), { recursive: true });
  await fsp.mkdir(join(storage, "c".repeat(64)));
  await Promise.all([
    writeFile(join(storage, ".upload", "root.img"), Buffer.alloc(archive.imageBytes, 3)),
    writeFile(join(storage, ".upload", "root.tar"), "partial"),
    writeFile(join(storage, kept), Buffer.alloc(archive.imageBytes, 7)),
    writeFile(join(storage, "notes.txt"), "not a root"),
    writeFile(join(directory, "beside-the-store"), "not in the store"),
  ]);
  const roots = await openGuestRoots(storage, {}, { floor: 0, cap: archive.imageBytes * 2 });
  assert.deepEqual(roots.offer().cached, [kept], "only a complete image named by its digest is offered");
  assert.equal(roots.offer().stagingBytes, archive.imageBytes * 2, "the interrupted upload holds no capacity");
  assert.deepEqual((await readdir(storage)).sort(), ["c".repeat(64), "notes.txt", kept].sort());
  assert.equal(await readFile(join(storage, "notes.txt"), "utf8"), "not a root");
  assert.equal(await readFile(join(directory, "beside-the-store"), "utf8"), "not in the store");
  await roots.settled();
});

test("RoCE root staging reserves the helper's bounded rings, whatever the image size", async t => {
  for (const [bytes, linkCount, pinned] of [
    [0, 1, 0], [17, 1, 2], [17, 2, 2], [MiB + 17, 1, 3], [8 * MiB, 1, 9], [8 * MiB + 1, 1, 11], [33 * MiB + 4097, 1, 38],
    [GiB + 12345, 1, 132], [64 * GiB, 1, 132], [16 * MiB, 2, 18], [300 * MiB + 12345, 2, 264], [64 * GiB, 2, 264],
  ]) assert.equal(rootRdmaPinnedMiB(bytes, linkCount), pinned, `${bytes} bytes over ${linkCount} links`);

  const image = { ...archive, imageBytes: 2 * GiB };
  const { roots, storage, stage, mode } = await storeWithStandInHelper(t, { cap: 4 * GiB });
  await writeFile(mode, "sparse");
  const member = `SHA256:${identity}`;
  assert.deepEqual(await stage(image, randomUUID(), member, () => assert.fail("no receiver starts without headroom for its rings"), 131),
    { status: "fallback", reason: "RoCE is unavailable for this root" });
  let during;
  const staged = await stage(image, randomUUID(), member, () => { during = roots.pinnedMiB(); }, 132);
  assert.ok(typeof staged === "object" && "transferMs" in staged, JSON.stringify(staged));
  assert.equal(during, 132, "a 2 GiB image holds 132 MiB of headroom while it arrives");
  assert.equal(roots.pinnedMiB(), 0);
  assert.equal((await stat(join(storage, image.sha256))).size, image.imageBytes);
});

test("a root that fails to sync, verify or publish leaves no cache entry and no partial file", async t => {
  for (const failure of ["sync", "short", "rename"]) await t.test(failure, async t => {
    const { roots, storage, stage, mode } = await storeWithStandInHelper(t, { cap: archive.imageBytes });
    const published = join(storage, archive.sha256);
    const member = `SHA256:${identity}`, job = randomUUID();
    const { renameSync } = fs;
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    if (failure === "rename") {
      t.mock.method(fs, "renameSync", (from, to) => {
        if (to === published) throw diskError();
        return renameSync(from, to);
      });
      syncBuiltinESMExports();
      await assert.rejects(stage(archive, job, member), /injected root store failure/);
    } else {
      await writeFile(mode, failure);
      const result = await stage(archive, job, member);
      assert.equal(result.status, "failed", JSON.stringify(result));
      assert.match(result.reason, failure === "sync" ? /could not sync the verified stripe/ : /did not verify/);
    }
    assert.deepEqual(await readdir(storage), []);
    assert.equal(roots.has(archive.sha256), false);
    assert.equal(roots.acquire(archive.sha256, job, member), undefined);
    assert.equal(roots.pinnedMiB(), 0);
    assert.equal(roots.offer().stagingBytes, archive.imageBytes, "the failed upload holds no cache capacity");

    t.mock.restoreAll();
    syncBuiltinESMExports();
    await writeFile(mode, "ok");
    assert.ok("transferMs" in await stage(archive, job, member));
    await using lease = roots.acquire(archive.sha256, job, member);
    assert.equal(lease.image, published);
    assert.deepEqual(await readFile(published), Buffer.alloc(archive.imageBytes, 7));
    assert.deepEqual(await readdir(storage), [archive.sha256]);
  });
});

test("only the staging job withdraws its root, and only while no job leases it", async t => {
  const { roots, storage, stage } = await storeWithStandInHelper(t, { cap: archive.imageBytes });
  const member = `SHA256:${identity}`, job = randomUUID();
  assert.ok("transferMs" in await stage(archive, job, member));
  await assert.rejects(roots.discard(archive.sha256, randomUUID(), member), /owned by another job/);
  const lease = roots.acquire(archive.sha256, job, member);
  await assert.rejects(roots.discard(archive.sha256, job, member), /still in use/);
  await lease[Symbol.asyncDispose]();
  await lease[Symbol.asyncDispose]();
  {
    await using second = roots.acquire(archive.sha256, randomUUID(), member);
    assert.equal(second.receipt.cache, "hit");
    await assert.rejects(roots.discard(archive.sha256, job, member), /still in use/, "a lease released twice gave up one use");
  }
  assert.equal(roots.offer().stagingBytes, archive.imageBytes);
  assert.equal(await roots.discard(archive.sha256, job, member), true);
  assert.deepEqual(await readdir(storage), []);
  assert.equal(roots.has(archive.sha256), false);
  assert.equal(await roots.discard(archive.sha256, job, member), false);
});

test("a leased root keeps its published path through reclamation, and an image being reclaimed is not offered", async t => {
  const idle = "b".repeat(64);
  const { directory, storage, roots, stage } = await storeWithStandInHelper(t, { seed: [idle] });
  const guestStarted = Promise.withResolvers(), guestFinished = Promise.withResolvers();
  const unlinking = Promise.withResolvers(), unlink = Promise.withResolvers();
  const bytes = Buffer.alloc(archive.imageBytes, 7);
  const provider = await providerFixture(t, {
    directory, roots, guestBackends: [wasmBackend, nativeBackend],
    async startGuest({ root }) {
      guestStarted.resolve(root.image);
      await guestFinished.promise;
      assert.deepEqual(await readFile(root.image), bytes);
      return { backend: nativeBackend };
    },
  });
  const member = provider.key.id, job = randomUUID();
  const second = { ...archive, sha256: "c".repeat(64) }, third = { ...archive, sha256: "d".repeat(64) };
  const { rm } = fsp;
  let refusals = 1;
  try {
    assert.ok("transferMs" in await stage(archive, job, member));
    const submission = await provider.submit({ root: archive }, { id: job });
    assert.equal(submission.status, 200);
    const image = await guestStarted.promise;
    assert.equal(image, join(storage, archive.sha256), "the guest boots the published image on disk");
    await assert.rejects(roots.discard(archive.sha256, job, member), /still in use/);

    t.mock.method(fsp, "rm", async (path, ...args) => {
      if (path === join(storage, idle)) {
        unlinking.resolve();
        await unlink.promise;
        if (refusals-- > 0) throw diskError();
      }
      return rm(path, ...args);
    });
    syncBuiltinESMExports();
    const refused = stage(second, randomUUID(), member);
    await unlinking.promise;
    assert.equal(roots.has(idle), false, "the offer is retired before the unlink");
    assert.equal(roots.acquire(idle, randomUUID(), member), undefined);
    unlink.resolve();
    await assert.rejects(refused, /injected root store failure/);
    assert.equal(roots.has(idle), true, "an image that could not be removed is still offered");
    assert.deepEqual((await readdir(storage)).sort(), [archive.sha256, idle].sort());

    assert.ok("transferMs" in await stage(second, randomUUID(), member, () => {
      assert.equal(roots.has(idle), false);
      assert.equal(roots.has(archive.sha256), true);
    }));
    assert.deepEqual(await readFile(image), bytes, "reclamation leaves a leased image in place");
    assert.match(await stage(third, randomUUID(), member), /with 0 available/,
      "a leased image and one reserved for its staging job are not reclaimable");
    assert.deepEqual((await readdir(storage)).sort(), [archive.sha256, second.sha256].sort());

    guestFinished.resolve();
    const outcome = (await events(submission)).at(-1);
    assert.equal(outcome.status, "done", JSON.stringify(outcome));
    while (roots.offer().stagingBytes !== archive.imageBytes) await delay(5, undefined, { signal: t.signal });
    assert.ok("transferMs" in await stage(third, randomUUID(), member));
    assert.equal(roots.has(archive.sha256), false, "the released image gave up its place");
    await assert.rejects(readFile(image), { code: "ENOENT" });
    assert.deepEqual((await readdir(storage)).sort(), [second.sha256, third.sha256].sort());
  } finally {
    unlink.resolve();
    guestFinished.resolve();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("pinned RoCE staging falls back before verification and publishes only complete compatible images", { timeout: 15_000 }, async t => {
  const directory = await mkdtemp(join(temporaryDirectory, "fabric-rdma-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const helper = join(directory, "helper.mjs");
  const mode = join(directory, "mode");
  const storage = join(directory, "store");
  await writeFile(helper, `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
const [,, command, descriptor, bytes] = process.argv;
const fd = Number(descriptor);
const token = readFileSync(0, "utf8").trim();
if (command !== "receive" || !/^[a-f0-9]{64}$/.test(token)) process.exit(1);
const mode = readFileSync(${JSON.stringify(mode)}, "utf8");
if (mode === "refuse") process.exit(75);
process.stdout.write("READY 31337\\n");
if (mode === "early") process.exitCode = 75;
else if (mode === "wait") {
  writeFileSync(fd, "incomplete");
  setInterval(() => {}, 1000);
} else if (mode === "mismatch") {
  writeFileSync(fd, "wrong");
  process.stderr.write("chunk digest mismatch");
  process.exitCode = 1;
} else if (mode === "sync") {
  writeFileSync(fd, Buffer.alloc(Number(bytes), 7));
  process.stderr.write("could not sync the verified stripe to disk");
  process.exitCode = 1;
} else {
  writeFileSync(fd, Buffer.alloc(Number(bytes), 7));
  process.stdout.write("OK 0\\n");
}
`, { mode: 0o700 });
  const options = { floor: 0, rdma: { helper: { path: helper, interfaces }, nativeDigest: identity },
    workDisks: { async allocate(mib, signal) {
      signal.throwIfAborted();
      const path = join(directory, `builder-${randomUUID()}.img`);
      await writeFile(path, "", { flag: "wx", mode: 0o600 });
      return { path, bytes: mib * MiB, filesystem: { madeBy: "guest" } };
    } },
  };
  const roots = await openGuestRoots(storage, {}, options);
  let disk;
  const backend = { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: identity };
  const provider = await providerFixture(t, {
    directory, roots, limits: { maxMemoryMiB: 2048, memoryBudgetMiB: 4096 },
    guestBackends: [wasmBackend, backend],
    startGuest: ({ root }) => { disk = root.image; return { backend }; },
  });
  const view = await provider.request("/v1/membership/view");
  const { offer } = await view.json();
  const { builder } = offer.roots.rdma;
  const unauthorized = await provider.request(`/v1/guest-roots/${provider.key.id}/${randomUUID()}`, { method: "POST", headers: {
    authorization: "Bearer refused", [guestRootHeader]: JSON.stringify(archive), [rootRdmaHeader]: JSON.stringify({ links, builder }),
  } });
  assert.equal(unauthorized.status, 401);
  await unauthorized.text();
  assert.deepEqual(offer.roots.rdma, { builder });

  const start = (request, { signal = t.signal, sent = () => ({ transferMs: 0.5 }), fallback, second } = {}) => {
    const id = randomUUID();
    let streamed = 0;
    const transfer = stageGuestRoot(provider.address, provider.token, id, archive, () => {
      assert.ok(fallback, "A failed authenticated transfer must not replay over TLS");
      streamed++;
      return Readable.from([Buffer.alloc(archive.archiveBytes)]);
    }, signal, [{ request, async send(ports, secret) {
      assert.deepEqual(ports, [31337]);
      assert.match(secret, /^[a-f0-9]{64}$/);
      return sent(secret);
    } }, ...(second ? [second] : [])]);
    return { id, transfer, streamed: () => streamed };
  };

  await writeFile(mode, "refuse");
  const written = [];
  const { open } = fsp;
  t.mock.method(fsp, "open", (path, ...args) => {
    if (path === join(storage, `.upload-${process.pid}`, "root.tar") && args[0] === "wx") written.push(String(path));
    return open(path, ...args);
  });
  syncBuiltinESMExports();
  const refusedEarly = start({ links, builder }, { fallback: true, sent: () => assert.fail("a receiver that refuses before it is ready sends no connection details") });
  assert.equal((await refusedEarly.transfer).status, "failed", "the invalid archive does not build an image");
  assert.equal(refusedEarly.streamed(), 1, "the root is sent once, as a TLS archive");
  assert.deepEqual(written, [join(storage, `.upload-${process.pid}`, "root.tar")], "and received once, into the store's own staging directory");
  if (process.platform === "linux") assert.equal((await diskBacking(storage)).kind, "disk");
  assert.deepEqual([roots.pendingBytes(), roots.pinnedMiB(), await readdir(storage)], [0, 0, []], "the refusal leaves no promise, no headroom charge and no upload");
  assert.deepEqual((await readdir(directory)).filter(name => name.startsWith("builder-")), []);
  fsp.open.mock.restore();
  syncBuiltinESMExports();

  await writeFile(mode, "early");
  const fallback = start({ links, builder }, { fallback: true, sent: () => ({ reason: "setup failed", notDispatched: true }) });
  assert.equal((await fallback.transfer).status, "failed");
  assert.equal(fallback.streamed(), 1);
  const uncertain = start({ links, builder });
  assert.match((await uncertain.transfer).reason, /may have dispatched/);
  assert.equal(uncertain.streamed(), 0);

  await writeFile(mode, "mismatch");
  const incompatible = start({ links, builder: "b".repeat(64) }, { fallback: true, sent: () => assert.fail("builder mismatch") });
  assert.equal((await incompatible.transfer).status, "failed");
  assert.equal(incompatible.streamed(), 1);
  assert.match((await start({ links, builder }).transfer).reason, /digest mismatch/);
  assert.deepEqual(await readdir(storage), []);
  await writeFile(mode, "sync");
  assert.match((await start({ links, builder }).transfer).reason, /could not sync the verified stripe/);
  assert.deepEqual(await readdir(storage), []);

  await writeFile(mode, "wait");
  const stop = new AbortController();
  const interrupted = start({ links, builder }, { signal: stop.signal, sent: () => { stop.abort(); return { reason: "aborted" }; } });
  await assert.rejects(interrupted.transfer);
  while (roots.pinnedMiB() !== 0 || roots.offer().stagingBytes === 0) await delay(5, undefined, { signal: t.signal });
  assert.deepEqual(await readdir(storage), []);

  await writeFile(mode, "ok");
  const uncheckedArchive = await start({ links }).transfer;
  assert.equal(uncheckedArchive.status, "failed");
  assert.match(uncheckedArchive.reason, /not an uncompressed tar/);
  assert.deepEqual(await readdir(storage), []);

  const built = start({ links: [{ sender: "10.90.0.2", receiver: "10.80.0.1" }], builder }, {
    sent: () => assert.fail("the first route was refused before dispatch"),
    second: { request: { links, builder }, async send() {
      assert.equal(roots.pinnedMiB(), rootRdmaPinnedMiB(archive.imageBytes, links.length));
      return { transferMs: 0.5 };
    } },
  });
  const outcome = await built.transfer;
  assert.deepEqual(outcome, { status: "ready", transfer: { bytes: archive.imageBytes, transferMs: 0.5, buildMs: 0, protocol: "rdma", kind: "image", links } });
  const guest = await events(await provider.submit({ root: archive }, { id: built.id }));
  assert.equal(guest.at(-1).status, "done", JSON.stringify(guest));
  assert.deepEqual(guest.at(-1).receipt.root, { sha256: archive.sha256, cache: "miss", buildMs: 0 });
  assert.deepEqual(guest.at(-1).receipt.transfers.find(transfer => transfer.kind === "root"),
    { kind: "root", protocol: "rdma", links });
  assert.equal(disk, join(storage, archive.sha256), "the guest boots the image published on disk");
  assert.deepEqual(await readdir(storage), [archive.sha256]);
  await roots.settled();
  const reopened = await openGuestRoots(storage, {}, options);
  assert.deepEqual(reopened.offer().cached, [archive.sha256]);
  await using image = reopened.acquire(archive.sha256, randomUUID(), provider.key.id);
  assert.equal(image.receipt.cache, "hit");
  assert.deepEqual(await readFile(image.image), Buffer.alloc(archive.imageBytes, 7));
  await reopened.settled();
});

const nodeBase = pathToFileURL(join(federationDirectory, "node") + "/");
const { helper } = await detectRdma(nodeBase);
const helperPath = helper?.path ?? await resolveNative("fabric-rdma", { base: nodeBase }).then(found => found.path, () => undefined);
const sized = (bytes, links) => new Promise(resolve => execFile(helperPath, ["pinned-mib", String(bytes), String(links)], { encoding: "utf8" },
  (error, stdout) => resolve(error ? `exit ${error.code}` : stdout)));
const helperRuns = helperPath !== undefined && await sized(0, 1) === "0\n";

test("the helper's ring sizing and the provider's reservation agree at every stripe shape", { skip: !helperRuns && "needs RDMA" }, async () => {
  const message = MiB, ring = 32 * MiB;
  const shapes = [0, 1, 17, message - 1, message, message + 1, chunk - 1, chunk, chunk + 1, 3 * chunk + 5, 4 * chunk, 4 * chunk + 1,
    7 * chunk + message + 3, 8 * chunk, 8 * chunk + 1, ring - message, ring, ring + chunk + 4097, 4 * ring, 4 * ring + 1, 8 * ring, 8 * ring + 1,
    300 * MiB + 12345, GiB + 12345, 64 * GiB];
  for (const links of [1, 2]) {
    for (const bytes of shapes) assert.equal(await sized(bytes, links), `${rootRdmaPinnedMiB(bytes, links)}\n`, `${bytes} bytes over ${links} links`);
  }
  assert.equal(await sized(64 * GiB + 1, 1), "exit 2");
  assert.equal(await sized(chunk, 3), "exit 2");
  assert.equal(await sized(chunk, 0), "exit 2");
});

test("the RoCEv2 helper builds with its own OpenSSL declarations, and doctor reports the transfer", { skip: !helper && "needs RDMA", timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(temporaryDirectory, "fabric-rdma-build-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const run = (file, args) => new Promise((resolve, reject) => execFile(file, args, { encoding: "utf8" },
    (error, stdout, stderr) => error ? reject(new Error(`${file} ${args.join(" ")}: ${stderr || error.message}`)) : resolve(stdout)));
  // A host with OpenSSL's runtime library and no development package takes this branch on its own.
  const flags = (await run("pkg-config", ["--cflags", "--libs", "libibverbs", "librdmacm"])).trim().split(/\s+/);
  const built = join(directory, "fabric-rdma");
  await run("cc", ["-std=c11", "-O3", "-Wall", "-Wextra", "-Werror", "-pthread", "-DFABRIC_RDMA_OWN_OPENSSL_DECLARATIONS",
    ...["fabric-rdma.c", "writeback.c"].map(file => fileURLToPath(new URL("../native/rdma/" + file, import.meta.url))),
    ...flags, "-l:libcrypto.so.3", "-o", built]);
  assert.equal(await run(built, ["devices"]), await run(helper.path, ["devices"]));

  const doctor = await run(process.execPath, [bin, "doctor"]);
  for (const link of helper.interfaces) {
    assert.ok(doctor.includes(`Transport ${link.address} TCP and RoCEv2 on ${link.roce}`));
  }
});

test("the RoCEv2 round trip responder measures two exchanges and rejects a wrong probe token",
  { skip: !helper && "needs RDMA", timeout: 15_000 }, async t => {
    const control = new AbortController();
    t.after(() => control.abort());
    const [link] = helper.interfaces;
    const ports = await listenRdmaProbes({ ...helper, interfaces: [link] }, 0, control.signal);
    const probe = ports.get(link.address);
    assert.ok(probe);
    const candidate = { kind: "rocev2", local: link.address, remote: link.address, device: link.roce, probe };
    const measure = probeTransports(helper, 0);
    const bad = { ...candidate, probe: { ...probe, token: "c".repeat(64) } };
    assert.equal(await measure(bad, AbortSignal.timeout(1_000)), undefined);
    for (let trial = 0; trial < 2; trial++) {
      const rtt = await measure(candidate, AbortSignal.timeout(1_000));
      assert.ok(rtt > 0, `got ${rtt} ms`);
    }
  });

const address = helper?.interfaces[0].address;
const limited = (memlockMiB, args) => memlockMiB === undefined ? [helper.path, args]
  : ["prlimit", [`--memlock=${memlockMiB * MiB}:${memlockMiB * MiB}`, helper.path, ...args]];

function startReceiver(t, path, bytes, digest, { addresses = [address], memlockMiB } = {}) {
  const fd = fs.openSync(path, "wx", 0o600);
  try {
    return startRootRdma(...limited(memlockMiB, ["receive", "3", String(bytes), digest, "1024",
      ...addresses.flatMap(local => [local, local, "0"])]), identity, t.signal, fd);
  } finally { fs.closeSync(fd); }
}

function startSender(t, path, bytes, digest, ports, { addresses = [address], memlockMiB, secret = identity } = {}) {
  return startRootRdma(...limited(memlockMiB, ["send", path, String(bytes), digest, "1024",
    ...addresses.flatMap((local, index) => [local, local, ports[index]])]), secret, t.signal);
}

async function announced(receiver) {
  return /^READY((?: [0-9]+)+)$/.exec((await receiver.lines.next()).value ?? "")?.[1].trim().split(" ");
}

async function remaining(child) {
  const lines = [];
  for (let next = await child.lines.next(); !next.done; next = await child.lines.next()) lines.push(next.value);
  return lines;
}

async function settle(sender, receiver) {
  const [sent, received, senderLines, receiverLines] =
    await Promise.all([sender.completion, receiver.completion, remaining(sender), remaining(receiver)]);
  return { sent, received, senderLines, receiverLines };
}

async function writeSource(path, bytes) {
  const hash = createHash("sha256"), block = Buffer.allocUnsafe(MiB);
  const file = await fsp.open(path, "wx", 0o600);
  try {
    for (let left = bytes; left > 0; left -= block.length) {
      const part = randomFillSync(block).subarray(0, Math.min(left, block.length));
      hash.update(part);
      await file.write(part);
    }
  } finally { await file.close(); }
  return hash.digest("hex");
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(path, { highWaterMark: MiB })) hash.update(chunk);
  return hash.digest("hex");
}

const sameBytes = (left, right) => new Promise(resolve => execFile("cmp", ["-s", left, right], error => resolve(!error)));

function procNumber(pid, file, pattern) {
  try { return Number(pattern.exec(fs.readFileSync(`/proc/${pid}/${file}`, "utf8"))?.[1] ?? 0); }
  catch { return 0; }
}

async function transferVerified(t, source, target, bytes, digest, options = {}) {
  const receiver = startReceiver(t, target, bytes, digest, options);
  try {
    const ports = await announced(receiver);
    if (!ports) assert.fail((await receiver.completion).reason);
    const reserved = await stat(target);
    assert.equal(reserved.size, bytes);
    assert.ok(reserved.blocks * 512 >= bytes, `the receiver holds ${reserved.blocks * 512} of ${bytes} bytes on disk before it is ready`);
    const sender = startSender(t, source, bytes, digest, ports, options);
    let sampling = true;
    const pinnedKiB = [0, 0];
    const sampled = (async () => {
      while (sampling) {
        for (const [index, child] of [sender, receiver].entries()) {
          pinnedKiB[index] = Math.max(pinnedKiB[index], procNumber(child.pid, "status", /^VmPin:\s+(\d+) kB$/m));
        }
        await delay(1);
      }
    })();
    const result = await settle(sender, receiver);
    sampling = false;
    await sampled;
    assert.equal(result.sent.code, 0, `sender: ${result.sent.reason}; receiver: ${result.received.reason}`);
    assert.equal(result.received.code, 0, result.received.reason);
    assert.match(result.senderLines.join("\n"), /^OK [0-9]+$/);
    assert.deepEqual(result.receiverLines, ["OK 0"]);
    assert.equal((await stat(target)).size, bytes);
    assert.equal(await sha256File(target), digest, `${bytes} bytes arrived intact`);
    assert.ok(await sameBytes(source, target), `${bytes} bytes compare equal`);
    return pinnedKiB;
  } finally {
    receiver.stop();
    await receiver.completion;
  }
}

async function diskDirectory(t, prefix) {
  const directory = await mkdtemp(join(temporaryDirectory, prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("RoCEv2 helper rejects a wrong token and authenticates the received bytes", { skip: !helper && "needs RDMA", timeout: 60_000 }, async t => {
  const directory = await diskDirectory(t, "fabric-rdma-test-");
  const send = join(directory, "send"), recv = join(directory, "receive");
  const bytes = MiB + 17;
  const digest = await writeSource(send, bytes);
  const attempt = async (path, senderDigest, refuseToken) => {
    const receiver = startReceiver(t, path, bytes, digest);
    try {
      const ports = await announced(receiver);
      assert.ok(ports);
      if (refuseToken) {
        const rejected = startSender(t, send, bytes, senderDigest, ports, { secret: "b".repeat(64) });
        assert.equal((await rejected.completion).code, 75);
      }
      return await settle(startSender(t, send, bytes, senderDigest, ports), receiver);
    } finally {
      receiver.stop();
      await receiver.completion;
    }
  };
  const valid = await attempt(recv, digest, true);
  assert.equal(valid.sent.code, 0, valid.sent.reason);
  assert.equal(valid.received.code, 0, valid.received.reason);
  assert.equal(await sha256File(recv), digest);
  const mismatch = await attempt(join(directory, "mismatch"), "c".repeat(64), false);
  assert.equal(mismatch.sent.code, 1, mismatch.sent.reason);
  assert.equal(mismatch.received.code, 1, mismatch.received.reason);
  assert.match(mismatch.received.reason, /chunk digest mismatch/);
  assert.deepEqual(mismatch.receiverLines, [], "an unverified file is never reported complete");
});

test("the RoCEv2 helper moves disk files of every stripe shape inside the provider's pinned reservation",
  { skip: !helper && "needs RDMA", timeout: 300_000 }, async t => {
    const directory = await diskDirectory(t, "fabric-rdma-shapes-");
    const pair = helper.interfaces.slice(0, 2).map(link => link.address);
    const shapes = [17, MiB + 17, 8 * MiB, 8 * MiB + 1, 33 * MiB + 4097].map(bytes => ({ bytes, addresses: [address] }));
    if (pair.length === 2) shapes.push({ bytes: 8 * chunk, addresses: pair }, { bytes: 9 * chunk + 1, addresses: pair });
    else t.diagnostic("two-link stripes need two RoCEv2 interfaces on this host");
    for (const { bytes, addresses } of shapes) {
      const source = join(directory, `source-${bytes}-${addresses.length}`), target = join(directory, `target-${bytes}-${addresses.length}`);
      const digest = await writeSource(source, bytes);
      const memlockMiB = rootRdmaPinnedMiB(bytes, addresses.length);
      await transferVerified(t, source, target, bytes, digest, { addresses, memlockMiB });
      await Promise.all([rm(source), rm(target)]);
    }
  });

test("a root several times its rings transfers inside the pinned reservation and is refused beneath it",
  { skip: !helper && "needs RDMA", timeout: 300_000 }, async t => {
    const directory = await diskDirectory(t, "fabric-rdma-bound-");
    const source = join(directory, "source"), target = join(directory, "target");
    const bytes = 384 * MiB + 4097;
    const digest = await writeSource(source, bytes);
    const reservedMiB = rootRdmaPinnedMiB(bytes, 1), ringMiB = 4 * 32;
    assert.equal(reservedMiB, 132);
    const pinned = await transferVerified(t, source, target, bytes, digest, { memlockMiB: reservedMiB });
    for (const [index, side] of ["sender", "receiver"].entries()) {
      assert.ok(pinned[index] >= ringMiB * 1024 && pinned[index] <= reservedMiB * 1024,
        `the ${side} pinned ${pinned[index]} kB for ${bytes} bytes, between its rings and its reservation`);
    }
    await rm(target);

    for (const refusing of ["sender", "receiver"]) {
      const receiver = startReceiver(t, target, bytes, digest, { ...(refusing === "receiver" && { memlockMiB: ringMiB - 1 }) });
      try {
        const ports = await announced(receiver);
        assert.ok(ports);
        const sender = startSender(t, source, bytes, digest, ports, { ...(refusing === "sender" && { memlockMiB: ringMiB - 1 }) });
        const sent = await sender.completion;
        assert.equal(sent.code, 75, `${refusing} below its rings: ${sent.reason}`);
        if (refusing === "receiver") assert.equal((await receiver.completion).code, 75);
        const refused = refusing === "sender" ? sent : await receiver.completion;
        assert.match(refused.reason, /Cannot allocate memory/);
      } finally {
        receiver.stop();
        await receiver.completion;
        await rm(target, { force: true });
      }
    }
  });

test("an interrupted RoCEv2 transfer reports no verified file, and its path takes the next transfer",
  { skip: !helper && "needs RDMA", timeout: 600_000 }, async t => {
    const directory = await diskDirectory(t, "fabric-rdma-interrupt-");
    const source = join(directory, "source"), target = join(directory, "target");
    const bytes = 384 * MiB + 4097;
    const digest = await writeSource(source, bytes);
    const interrupt = async victim => {
      for (let attempt = 0; attempt < 5; attempt++) {
        await rm(target, { force: true });
        const receiver = startReceiver(t, target, bytes, digest);
        try {
          const ports = await announced(receiver);
          assert.ok(ports);
          const sender = startSender(t, source, bytes, digest, ports);
          let over = false;
          void Promise.race([sender.completion, receiver.completion]).then(() => { over = true; });
          while (!over && procNumber(receiver.pid, "io", /^wchar: (\d+)$/m) < MiB) await delay(1);
          (victim === "receiver" ? receiver : sender).stop();
          const result = await settle(sender, receiver);
          if ((victim === "receiver" ? result.sent : result.received).code !== 0) return result;
        } finally {
          receiver.stop();
          await receiver.completion;
        }
      }
      assert.fail(`the transfer finished before the ${victim} could be killed, five times`);
    };

    const lostReceiver = await interrupt("receiver");
    assert.equal(lostReceiver.sent.code, 1, `a partial send is not a refusal before dispatch: ${lostReceiver.sent.reason}`);
    assert.deepEqual(lostReceiver.senderLines, []);
    assert.notEqual(await sha256File(target), digest);

    const lostSender = await interrupt("sender");
    assert.equal(lostSender.received.code, 1, lostSender.received.reason);
    assert.deepEqual(lostSender.receiverLines, [], "a partial file is never reported complete");
    assert.notEqual(await sha256File(target), digest);

    assert.throws(() => startReceiver(t, target, bytes, digest), { code: "EEXIST" });
    await rm(target);
    await transferVerified(t, source, target, bytes, digest);
  });

test("a provider receives a root over RoCEv2 onto its cache filesystem and publishes only a verified image",
  { skip: !helper && "needs RDMA", timeout: 300_000 }, async t => {
    const directory = await diskDirectory(t, "fabric-rdma-provider-");
    const storage = join(directory, "store"), source = join(directory, "source");
    const bytes = 40 * MiB + 4097;
    const root = { sha256: await writeSource(source, bytes), archiveBytes: 512, imageBytes: bytes };
    const self = helper.interfaces[0];
    const link = { sender: self.address, receiver: self.address };
    const roots = await openGuestRoots(storage, {}, { floor: 0, rdma: { helper: { ...helper, interfaces: [self] }, nativeDigest: identity } });
    t.after(() => roots.settled());
    const { builder } = roots.offer().rdma;
    const member = `SHA256:${identity}`;
    const receive = (job, signal, connect) => roots.stageRdma({ links: [link], builder }, root, job, member, signal, 1024, 1024, connect);
    const send = (frame, digest = root.sha256) => startRootRdma(helper.path,
      ["send", source, String(bytes), digest, "1024", self.address, self.address, String(frame.ports[0])], frame.secret, t.signal);
    const upload = () => readdir(join(storage, `.upload-${process.pid}`)).catch(() => []);
    const memory = BigInt(fs.statfsSync("/dev/shm", { bigint: true }).type);

    let sender;
    const mismatched = await receive(randomUUID(), t.signal, frame => { sender = send(frame, "c".repeat(64)); });
    assert.equal(mismatched.status, "failed", JSON.stringify(mismatched));
    assert.match(mismatched.reason, /chunk digest mismatch/);
    assert.equal((await sender.completion).code, 1);
    assert.deepEqual(await readdir(storage), []);

    const cancel = new AbortController();
    let partial;
    await assert.rejects(receive(randomUUID(), cancel.signal, () => {
      partial = fs.statSync(join(storage, `.upload-${process.pid}`, "root.img"));
      cancel.abort(new Error("the submitter left"));
    }), /the submitter left/);
    assert.equal(partial.size, bytes, "the receiver held the whole file on disk before the provider answered");
    assert.ok(partial.blocks * 512 >= bytes);
    assert.deepEqual(await readdir(storage), []);
    assert.equal(roots.pinnedMiB(), 0);

    const job = randomUUID();
    let during, staging;
    const staged = await receive(job, t.signal, frame => {
      during = roots.pinnedMiB();
      staging = fs.statfsSync(join(storage, `.upload-${process.pid}`, "root.img"), { bigint: true }).type;
      sender = send(frame);
    });
    assert.ok(typeof staged === "object" && "transferMs" in staged, JSON.stringify(staged));
    assert.equal(staged.buildMs, 0);
    assert.equal((await sender.completion).code, 0);
    assert.equal(during, rootRdmaPinnedMiB(bytes, 1));
    assert.notEqual(staging, memory, "the upload is not received into a memory filesystem");
    assert.deepEqual(await upload(), []);
    assert.deepEqual(await readdir(storage), [root.sha256]);
    await using lease = roots.acquire(root.sha256, job, member);
    assert.equal(lease.image, join(storage, root.sha256));
    assert.deepEqual(lease.transfer, { kind: "root", protocol: "rdma", links: [link] });
    const published = await stat(lease.image);
    assert.equal(published.size, bytes);
    assert.ok(published.blocks * 512 >= bytes, "every block of the published image is allocated on disk");
    assert.equal(await sha256File(lease.image), root.sha256, "the published image is the sender's file");
    assert.ok(await sameBytes(source, lease.image));
  });

test("the RoCEv2 receiver refuses a destination on a memory filesystem",
  { skip: !helper ? "needs RDMA" : !fs.existsSync("/dev/shm") && "needs /dev/shm", timeout: 60_000 }, async t => {
    const directory = await mkdtemp(join("/dev/shm", "fabric-rdma-refused-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const target = join(directory, "target");
    const receiver = startReceiver(t, target, 17, identity);
    assert.equal(await announced(receiver), undefined, "the receiver does not become ready");
    const refused = await receiver.completion;
    assert.equal(refused.code, 75, refused.reason);
    assert.match(refused.reason, /could not be opened on disk/);
    assert.equal((await stat(target)).size, 0, "no payload byte reached the memory filesystem");
  });

test("root offers distinguish cache capacity from reclaimable disk blocks", async t => {
  const storage = await mkdtemp(join(temporaryDirectory, "fabric-sparse-"));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const file = join(storage, identity);
  await writeFile(file, "root");
  await fsp.truncate(file, 16 * MiB);
  const allocated = (await stat(file)).blocks * 512;
  let free = MiB;
  const roots = await openGuestRoots(storage, {}, { floor: 0, cap: 20 * MiB, freeBytes: () => free });
  assert.equal(roots.offer().stagingBytes, Math.min(20 * MiB, free + allocated));
  await fsp.link(file, join(storage, "other-link"));
  assert.equal(roots.offer().stagingBytes, free);
  free = 50 * MiB;
  assert.equal(roots.offer().stagingBytes, 20 * MiB);
});
