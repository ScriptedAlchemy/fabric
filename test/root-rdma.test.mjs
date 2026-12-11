import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp, { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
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
import { listenRdmaProbes, probeTransports, rootRdmaHelper, startRootRdma } from "@fabric/guest/rdma";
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
const links = [{ sender: "10.80.0.2", receiver: "10.80.0.1" }];
const nativeBackend = { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: identity };

async function rootStore(t, { seed = [], cap = archive.imageBytes * 2, log } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-root-reclaim-"));
  const storage = join(directory, "store");
  const helper = join(directory, "helper.mjs");
  let roots;
  t.after(async () => {
    try { await roots?.settled(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  await fsp.mkdir(storage);
  await Promise.all(seed.map(digest => writeFile(join(storage, digest), Buffer.alloc(archive.imageBytes))));
  await writeFile(helper, `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
readFileSync(0);
process.stdout.write("READY 31337\\n");
writeFileSync(process.argv[3], Buffer.alloc(Number(process.argv[4]), 7));
process.stdout.write("OK 0\\n");
`, { mode: 0o700 });
  roots = await openGuestRoots(storage, {}, {
    cap, floor: 0, log, rdma: { helper: { path: helper, interfaces }, nativeDigest: identity, memoryDirectory: directory, log },
  });
  const { builder } = roots.offer().rdma;
  return { directory, storage, roots, stage: (root, job, member, connect = () => {}) =>
    roots.stageRdma({ links, builder }, root, job, member, t.signal, 100, 0, connect) };
}

test("RDMA root staging validates endpoints and wire frames", () => {
  for (const bad of [[], [...links, ...links], [{ ...links[0], sender: "127.0.0.1" }]]) {
    assert.equal(parseRootRdmaRequest(JSON.stringify({ links: bad })).ok, false);
  }
  assert.equal(parseRootRdmaRequest(JSON.stringify({ links, builder: identity })).ok, true);
  assert.equal(parseRootRdmaFrame(JSON.stringify({ status: "connect", ports: [65536], secret: identity })).ok, false);
  assert.equal(parseRootRdmaFrame(JSON.stringify({ status: "connect", ports: [1234], secret: "weak" })).ok, false);
});

test("root staging reclaims idle durable entries without evicting leased images", async t => {
  const idle = "b".repeat(64);
  const active = "c".repeat(64);
  const logs = [];
  const { directory, storage, roots, stage } = await rootStore(t, { seed: [idle, active], log: message => logs.push(message) });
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

function diskError() {
  return Object.assign(new Error("injected root persistence failure"), { code: "EIO" });
}

test("failed root persistence keeps the handoff, then releases idle cache capacity", async t => {
  for (const operation of ["copyFile", "sync", "rename"]) await t.test(operation, async t => {
    const { roots, storage, stage } = await rootStore(t, { cap: archive.imageBytes });
    const partial = join(storage, `.persist.${archive.sha256}`);
    const { copyFile, open, rename, rm } = fsp;
    const firstCleaned = Promise.withResolvers(), retryCleaned = Promise.withResolvers();
    let attempts = 0, cleanups = 0;
    t.mock.method(fsp, "copyFile", async (from, to, ...args) => {
      if (to === partial) {
        attempts++;
        if (operation === "copyFile") throw diskError();
      }
      return copyFile(from, to, ...args);
    });
    if (operation === "sync") t.mock.method(fsp, "open", async (path, ...args) => {
      const file = await open(path, ...args);
      if (path === partial) file.sync = async () => { throw diskError(); };
      return file;
    });
    if (operation === "rename") t.mock.method(fsp, operation, async (from, ...args) => {
      if (from === partial) throw diskError();
      return rename(from, ...args);
    });
    t.mock.method(fsp, "rm", async (path, ...args) => {
      await rm(path, ...args);
      if (path === partial) (++cleanups === 1 ? firstCleaned : retryCleaned).resolve();
    });
    const statfsSync = fs.statfsSync;
    let diskBytes;
    t.mock.method(fs, "statfsSync", (path, ...args) =>
      path === storage && diskBytes !== undefined ? { bavail: diskBytes, bsize: 1 } : statfsSync(path, ...args));
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

    const member = `SHA256:${identity}`, job = randomUUID();
    const replacement = { ...archive, sha256: "b".repeat(64) };
    assert.ok("transferMs" in await stage(archive, job, member));
    await firstCleaned.promise;
    await nextTurn();
    assert.equal(attempts, 2);
    await retryCleaned.promise;
    await nextTurn();
    assert.deepEqual(await readdir(storage), []);
    assert.equal(roots.offer().stagingBytes, 0, "the failed copy still belongs to the staging job");
    assert.match(await stage(replacement, randomUUID(), member), /with 0 available/);

    const lease = roots.acquire(archive.sha256, job, member);
    assert.equal(lease.receipt.cache, "miss");
    assert.deepEqual(await readFile(lease.image), Buffer.alloc(archive.imageBytes, 7));
    assert.equal(roots.offer().stagingBytes, 0);
    await assert.rejects(roots.discard(archive.sha256, job, member), /still in use/);
    await lease[Symbol.asyncDispose]();
    await lease[Symbol.asyncDispose]();
    diskBytes = archive.imageBytes - 1;
    assert.equal(roots.offer().stagingBytes, diskBytes, "a volatile root cannot credit disk space");
    assert.match(await stage(replacement, randomUUID(), member), /with 4095 available/);
    assert.ok(roots.has(archive.sha256), "a disk-space refusal did not evict the root");
    diskBytes = undefined;
    assert.equal(roots.offer().stagingBytes, archive.imageBytes);

    await assert.rejects(roots.discard(archive.sha256, randomUUID(), member), /owned by another job/);
    if (operation === "rename") assert.equal(await roots.discard(archive.sha256, job, member), true);
    assert.ok("transferMs" in await stage(replacement, randomUUID(), member, () => {
      assert.equal(roots.acquire(archive.sha256, randomUUID(), member), undefined);
    }));
    assert.equal(roots.has(archive.sha256), false);
    await assert.rejects(readFile(lease.image), { code: "ENOENT" });
    assert.equal(roots.offer().stagingBytes, 0, "the replacement is charged once");
  });
});

test("a live root reader survives persistence failure, retry and reclamation", async t => {
  const idle = "b".repeat(64);
  const { directory, storage, roots, stage } = await rootStore(t, { seed: [idle] });
  const { copyFile, rename, rm } = fsp;
  const partial = join(storage, `.persist.${archive.sha256}`);
  const first = Promise.withResolvers(), retry = Promise.withResolvers(), published = Promise.withResolvers();
  const volatileRemoved = Promise.withResolvers();
  const failed = Promise.withResolvers();
  const guestStarted = Promise.withResolvers(), guestFinished = Promise.withResolvers();
  let volatilePath;
  let attempts = 0;
  t.mock.method(fsp, "copyFile", async (from, to, ...args) => {
    if (to === partial) {
      if (++attempts === 1) {
        await first.promise;
        throw diskError();
      }
      await retry.promise;
    }
    return copyFile(from, to, ...args);
  });
  t.mock.method(fsp, "rm", async (path, ...args) => {
    await rm(path, ...args);
    if (path === partial) failed.resolve();
    if (path === volatilePath) volatileRemoved.resolve();
  });
  t.mock.method(fsp, "rename", async (from, to, ...args) => {
    await rename(from, to, ...args);
    if (from === partial) published.resolve();
  });
  syncBuiltinESMExports();

  const provider = await providerFixture(t, {
    directory, roots, guestBackends: [wasmBackend, nativeBackend],
    async startGuest({ root }) {
      guestStarted.resolve(root.image);
      await guestFinished.promise;
      assert.deepEqual(await readFile(root.image), Buffer.alloc(archive.imageBytes, 7));
      return { backend: nativeBackend };
    },
  });
  const member = provider.key.id, job = randomUUID();
  const replacement = { ...archive, sha256: "c".repeat(64) };
  const bytes = Buffer.alloc(archive.imageBytes, 7);
  try {
    assert.ok("transferMs" in await stage(archive, job, member));
    await assert.rejects(roots.discard(archive.sha256, job, member), /still in use or being persisted/);
    const submission = await provider.submit({ root: archive }, { id: job });
    assert.equal(submission.status, 200);
    volatilePath = await guestStarted.promise;
    assert.deepEqual(await readFile(volatilePath), bytes);
    first.resolve();
    await failed.promise;
    await nextTurn();
    assert.equal(attempts, 2, "the first failure triggered one retry");
    assert.equal(roots.offer().stagingBytes, archive.imageBytes);
    await assert.rejects(roots.discard(archive.sha256, job, member), /still in use or being persisted/);
    assert.ok("transferMs" in await stage(replacement, randomUUID(), member, () => {
      assert.equal(roots.has(idle), false);
      assert.equal(roots.has(archive.sha256), true);
    }));
    assert.deepEqual(await readFile(volatilePath), bytes);
    retry.resolve();
    await published.promise;
    await nextTurn();
    const durable = roots.acquire(archive.sha256, randomUUID(), member);
    assert.equal(durable.image, join(storage, archive.sha256));
    assert.deepEqual(await readFile(durable.image), bytes);
    assert.deepEqual(await readFile(volatilePath), bytes, "publication does not move a live reader's path");
    await durable[Symbol.asyncDispose]();
    guestFinished.resolve();
    const outcome = (await events(submission)).at(-1);
    assert.equal(outcome.status, "done", JSON.stringify(outcome));
    await volatileRemoved.promise;
    assert.equal(attempts, 2);
    assert.equal(roots.offer().stagingBytes, archive.imageBytes, "the durable image is now idle and charged only once");
    await assert.rejects(readFile(volatilePath), { code: "ENOENT" });
  } finally {
    first.resolve();
    retry.resolve();
    guestFinished.resolve();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("pinned RoCE staging falls back before verification and publishes only complete compatible images", { timeout: 15_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-rdma-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const helper = join(directory, "helper.mjs");
  const mode = join(directory, "mode");
  const storage = join(directory, "store");
  await writeFile(helper, `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
const [,, command, path, bytes] = process.argv;
const token = readFileSync(0, "utf8").trim();
if (command !== "receive" || !/^[a-f0-9]{64}$/.test(token)) process.exit(1);
process.stdout.write("READY 31337\\n");
const mode = readFileSync(${JSON.stringify(mode)}, "utf8");
if (mode === "early") process.exitCode = 75;
else if (mode === "wait") {
  writeFileSync(path, "incomplete");
  setInterval(() => {}, 1000);
} else if (mode === "mismatch") {
  writeFileSync(path, "wrong");
  process.stderr.write("chunk digest mismatch");
  process.exitCode = 1;
} else {
  writeFileSync(path, Buffer.alloc(Number(bytes), 7));
  process.stdout.write("OK 0\\n");
}
`, { mode: 0o700 });
  const options = { floor: 0, rdma: { helper: { path: helper, interfaces }, nativeDigest: identity, memoryDirectory: directory } };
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
    second: { request: { links, builder }, async send() { return { transferMs: 0.5 }; } },
  });
  const outcome = await built.transfer;
  assert.deepEqual(outcome, { status: "ready", transfer: { bytes: archive.imageBytes, transferMs: 0.5, buildMs: 0, protocol: "rdma", kind: "image", links } });
  const guest = await events(await provider.submit({ root: archive }, { id: built.id }));
  assert.equal(guest.at(-1).status, "done", JSON.stringify(guest));
  assert.deepEqual(guest.at(-1).receipt.root, { sha256: archive.sha256, cache: "miss", buildMs: 0 });
  assert.deepEqual(guest.at(-1).receipt.transfers.find(transfer => transfer.kind === "root"),
    { kind: "root", protocol: "rdma", links });
  // Persistence can finish while the guest uses its lease. Read the durable image after shutdown.
  assert.ok(disk);
  await roots.settled();
  assert.deepEqual(await readdir(storage), [archive.sha256]);
  const reopened = await openGuestRoots(storage, {}, options);
  assert.deepEqual(reopened.offer().cached, [archive.sha256]);
  await using image = reopened.acquire(archive.sha256, randomUUID(), provider.key.id);
  assert.equal(image.receipt.cache, "hit");
  assert.deepEqual(await readFile(image.image), Buffer.alloc(archive.imageBytes, 7));
  await reopened.settled();
});

const helper = await rootRdmaHelper(pathToFileURL(join(federationDirectory, "node") + "/"));
test("the RoCEv2 helper builds with its own OpenSSL declarations, and doctor reports the transfer", { skip: !helper && "needs RDMA", timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-rdma-build-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const run = (file, args) => new Promise((resolve, reject) => execFile(file, args, { encoding: "utf8" },
    (error, stdout, stderr) => error ? reject(new Error(`${file} ${args.join(" ")}: ${stderr || error.message}`)) : resolve(stdout)));
  // A host with OpenSSL's runtime library and no development package takes this branch on its own.
  const flags = (await run("pkg-config", ["--cflags", "--libs", "libibverbs", "librdmacm"])).trim().split(/\s+/);
  const built = join(directory, "fabric-rdma");
  await run("cc", ["-std=c11", "-O3", "-Wall", "-Wextra", "-Werror", "-pthread", "-DFABRIC_RDMA_OWN_OPENSSL_DECLARATIONS",
    fileURLToPath(new URL("../native/rdma/fabric-rdma.c", import.meta.url)), ...flags, "-l:libcrypto.so.3", "-o", built]);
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

test("RoCEv2 helper rejects a wrong token and authenticates the received bytes", { skip: !helper && "needs RDMA", timeout: 20_000 }, async t => {
  const directory = await mkdtemp(join("/dev/shm", "fabric-rdma-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const send = join(directory, "send"), recv = join(directory, "receive");
  const bytes = Buffer.alloc(2 ** 20 + 17, 9);
  await writeFile(send, bytes);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const address = helper.interfaces[0].address;
  const attempt = async (path, senderDigest, refuseToken) => {
    const receive = startRootRdma(helper.path, ["receive", path, String(bytes.length), digest, "1024", address, address, "0"], identity, t.signal);
    try {
      const first = await receive.lines.next();
      assert.match(first.value, /^READY [0-9]+$/);
      const port = first.value.split(" ")[1];
      const args = ["send", send, String(bytes.length), senderDigest, "1024", address, address, port];
      if (refuseToken) {
        const rejected = startRootRdma(helper.path, args, "b".repeat(64), t.signal);
        assert.equal((await rejected.completion).code, 75);
      }
      const accepted = startRootRdma(helper.path, args, identity, t.signal);
      return { sender: await accepted.completion, receiver: await receive.completion };
    } finally {
      receive.stop();
      await receive.completion;
    }
  };
  const valid = await attempt(recv, digest, true);
  assert.equal(valid.sender.code, 0, valid.sender.reason);
  assert.equal(valid.receiver.code, 0, valid.receiver.reason);
  assert.deepEqual(await readFile(recv), bytes);
  const mismatch = await attempt(join(directory, "mismatch"), "c".repeat(64), false);
  assert.equal(mismatch.sender.code, 1, mismatch.sender.reason);
  assert.equal(mismatch.receiver.code, 1, mismatch.receiver.reason);
  assert.match(mismatch.receiver.reason, /chunk digest mismatch/);
});
