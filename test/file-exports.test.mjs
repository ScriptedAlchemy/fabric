import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { link, mkdtemp, mkdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import test from "node:test";
import { setImmediate as immediate, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { pinnedRequest, readMembershipBody } from "@fabric/contract/membership-tls";
import { membershipWire } from "@fabric/contract/membership";
import { PeerSessions } from "@fabric/peer";
import { loadPeerEngine } from "@fabric/peer/native";
import { PeerFrames } from "@fabric/peer/frames";
import { LeaseAdmissions } from "@fabric/peer/lease";
import { decodePeerFilesystemPage, encodePeerHeader, encodePeerPath, peerOperation, peerSmallBytes } from "@fabric/contract/peer";
import { openPeerMount } from "@fabric/client/peer-mount";
import { PeerJobClient } from "@fabric/client/peer-jobs";
import { redeemInvite } from "@fabric/client/discovery-enrollment";
import { filesystemFromOperations } from "../packages/client/src/filesystem-client.ts";
import { createFileExports, mountTeardownMs } from "@fabric/provider/file-exports";
import { computeMembership } from "@fabric/provider/membership-service";
import { MemberStore } from "@fabric/provider/membership-store";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { createWorkspaceServer } from "@fabric/provider/workspace-provider";
import { guestArchitecture } from "@fabric/contract";
import { hostLinks, sharesIpv4Subnet } from "@fabric/contract/transports";
import { detectRdma } from "@fabric/guest/rdma";
import { hostMemorySampler, readHostAvailableMemoryMiB } from "../packages/provider/src/host-memory.ts";
import { mainModule, nativeAssetBase } from "../packages/cli/src/build-dir.ts";
import { localControl } from "../packages/cli/src/enrollment.ts";
import { publishExport } from "../packages/cli/src/share.ts";
import { prepareWasm } from "../packages/cli/src/local.ts";
import { nativePeer } from "../packages/cli/src/peer.ts";
import { resolveNative } from "@fabric/guest/native";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";
import { checkDirectoryCancellation } from "./fixtures/peer-directory-cancellation.mjs";

const job = "job-one";
const run = promisify(execFile);

test("the provider refuses opens at its process descriptor budget and reuses a released reservation", {
  skip: process.platform !== "linux" && "needs Linux RLIMIT_NOFILE",
}, async t => {
  const fabric = await openFabric(t);
  const fixture = fileURLToPath(new URL("./fixtures/file-descriptor-budget.mjs", import.meta.url));
  const { stdout } = await run("sh", ["-ec", 'ulimit -n 80; exec "$@"', "descriptor-budget", process.execPath, fixture, fabric.root]);
  t.diagnostic(stdout.trim());
});

async function document(response) {
  const text = new TextDecoder().decode(await readMembershipBody(response, 64 * 1024));
  return { status: response.statusCode, body: JSON.parse(text) };
}

async function openFabric(t, beforeMemberView = () => {}, rdma, nativeLocks = rdma?.engine, receive = frame => frame) {
  const dir = await mkdtemp(join(tmpdir(), "fabric-files-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "fixtures");
  await mkdir(root);
  await writeFile(join(root, "hello"), "hello");
  const seedKey = await providerIdentity(join(dir, "seed"));
  const authority = await MemberStore.open(join(dir, "authority.json"), seedKey.id, "seed", "files");
  let address;
  const logs = [];
  const files = await createFileExports({
    exporter: seedKey.id,
    home: join(dir, "seed"),
    origin: () => address.url,
    log: message => logs.push(message),
    nativeLocks,
    liveMembers: async () => {
      await beforeMemberView();
      return new Set([seedKey.id, ...authority.providers().map(provider => provider.id)]);
    },
  });
  const hash = "b".repeat(64);
  const membership = computeMembership({
    id: seedKey.id, authority, verify: (token, scope) => authority.verify(token, seedKey.id, scope),
    address: () => address,
    capabilities: () => ({
      schema: 1, id: seedKey.id, name: "seed", host: createHash("sha256").update(seedKey.id).digest("hex"), platform: process.platform, architecture: guestArchitecture(process.arch), workspaces: ["work"],
      release: { name: `fabric_${hash}`, publisher: seedKey.id, version: "0.0.0", artifactManifest: hash },
      backends: [{ kind: "wasm", cost: "emulated", wasmKernel: hash, jit: false }],
      unavailable: [], limits: { cores: 1, capacitySlots: 1, maxGuestMemoryMiB: 64, maxSeconds: 10 },
    }),
    offer: () => ({ provider: seedKey.id, freeCores: 1, freeSlots: 1, freeMemoryMiB: 64, freeGuestBudgetMiB: 64, at: Date.now() }),
  });
  const guestBackend = { kind: "wasm", cost: "emulated", wasmKernel: hash, jit: false };
  const server = await createWorkspaceServer({
    membership, files, providerId: seedKey.id, name: "seed", workspaces: { work: dir }, cpus: 1, guestBackends: [guestBackend],
    tls: { cert: seedKey.cert, key: seedKey.key, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" },
    async startGuest({ mounts }, { signal }) {
      const mount = await files.openLocal(mounts[0].grant, signal);
      await mount.close();
      throw new Error("This test does not run guests");
    },
  });
  // Each command the exporter answers, by operation: a remote member pays one round trip for each.
  const served = [];
  const listener = rdma?.address ?? "127.0.0.1";
  const link = address => ({ address, prefix: 1, mbps: null, roce: rdma.device });
  const native = rdma && { engine: {
    laneBytes: rdma.engine.laneBytes,
    // TLS uses two host addresses for pinned admission. Verbs uses the real device for both ends.
    start: (_local, _remote, ...args) => rdma.engine.start(rdma.address, rdma.address, ...args),
  }, memory: { floorMiB: Math.max(0, Math.min(20_480, (readHostAvailableMemoryMiB() ?? 0) - 4096)), sample: hostMemorySampler() } };
  const accepting = new PeerSessions({ key: seedKey, localLinks: rdma ? [link(listener)] : [], native, admit: async () => true, handle: (session, frame, body, signal) => {
    if (frame.operation === peerOperation.job) return server.handlePeer(session, frame, body, signal);
    accepted.set(session.peer, session);
    served.push(frame.operation === peerOperation.path && !frame.handle ? `path:${body[0]}` : `op:${frame.operation}`);
    return files.handlePeer(session, receive(frame), body, signal);
  } });
  const senders = new Map(), accepted = new Map();
  server.on("upgrade", (request, socket, head) => { void accepting.accept(request, socket, head); });
  t.after(async () => {
    accepting.close();
    for (const sender of senders.values()) sender.close();
    await files.close();
    if (server.listening) await server[Symbol.asyncDispose]();
  });
  server.listen(0, listener);
  await once(server, "listening");
  const url = `https://${listener}:${server.address().port}`;
  address = { id: seedKey.id, url, ...(rdma && { links: [{ url, prefix: 1, mbps: null, roce: rdma.device }] }) };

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

  async function mount(key, grant, onSession) {
    let sender = senders.get(key.id);
    if (!sender) {
      sender = new PeerSessions({ key, localLinks: rdma ? [link(rdma.requester)] : [], native, admit: async () => false, handle: async () => ({}) });
      senders.set(key.id, sender);
    }
    if (onSession) onSession(await sender.connect(address, t.signal));
    return openPeerMount(sender, address, grant, grant, t.signal);
  }
  const drop = key => senders.get(key.id)?.close();
  return { dir, root, files, seedKey, authority, enroll, post, mount, drop, served, accepted, logs, address };
}

async function localMount(fabric, grant, signal) {
  const local = await fabric.files.openLocal(grant, signal);
  const fs = filesystemFromOperations((op, args, transfer) => local.execute({
    op, args: transfer instanceof Uint8Array ? [...args, Buffer.from(transfer)] : args,
  }), signal);
  return { ...fs, close: local.close };
}

async function localRdma(t) {
  const [{ helper }, engine] = await Promise.all([detectRdma(nativeAssetBase, t.signal), nativePeer(t.signal)]);
  if (!helper || !engine) return t.skip("needs RDMA");
  const [{ address, roce: device }] = helper.interfaces;
  const requester = hostLinks().find(link => link.address !== address && !link.address.startsWith("127.") && sharesIpv4Subnet(link, address, 1));
  if (!requester) return t.skip("needs RDMA with two unicast addresses for a local peer pair");
  return { address, requester: requester.address, device, engine };
}

for (const [name, protocol] of [["own provider", null], ["pinned TLS peer", "tls"], ["native peer", "rdma"]]) {
  test(`an established mount outlives its bind grant on the ${name}`, async t => {
    const rdma = protocol === "rdma" ? await localRdma(t) : undefined;
    if (protocol === "rdma" && !rdma) return;
    const fabric = await openFabric(t, undefined, rdma);
    const member = protocol ? await fabric.enroll("writer") : fabric.seedKey;
    const mount = grant => protocol ? fabric.mount(member, grant) : localMount(fabric, grant, t.signal);
    const ttlMs = 60_000;
    t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: Date.now() });
    await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "rw", allow: "enrolled", ttlMs });
    const grant = await fabric.post(member, "/v1/files/grants", { export: "fixtures", audience: member.id, job, mode: "rw" });
    assert.equal(grant.status, 200, JSON.stringify(grant.body));
    const fs = await mount(grant.body);
    const flags = { read: true, write: true, truncate: false, append: false };
    const held = await fs.open("/hello", flags);
    try {
      assert.equal(protocol && fs.transfer("/work")?.protocol, protocol);
      t.mock.timers.tick(ttlMs);
      assert.equal(Buffer.from(await held.read(0, 5)).toString(), "hello");
      await held.write(0, Buffer.from("world"));
      const reopened = await fs.open("/hello", flags);
      assert.equal(Buffer.from(await reopened.read(0, 5)).toString(), "world");
      await reopened.close();
      const created = await fs.create("/new", 0o644);
      await created.write(0, Buffer.from("after expiry"));
      await created.close();
      assert.equal(await readFile(join(fabric.root, "new"), "utf8"), "after expiry");
      const expiry = `Mount grant for export fixtures and job ${job} expired at ${new Date(grant.body.expiresAt).toISOString()}`;
      await assert.rejects(mount(grant.body), { code: "EACCES", message: expiry });
      assert.deepEqual(fabric.logs, [expiry]);
      assert.equal(fabric.files.unpublish("fixtures"), true);
      await assert.rejects(fs.getattr("/hello"), { code: "EACCES" });
    } finally {
      await fs.close();
      t.mock.timers.reset();
    }
  });
}

for (const route of ["local", "tls", "rdma"]) {
  test(`a quiet writable mapping outlives its bind grant and retains ownership on ${route}`, async t => {
    const rdma = route === "rdma" ? await localRdma(t) : undefined;
    if (route === "rdma" && !rdma) return;
    const fabric = await openFabric(t, undefined, rdma);
    const holder = route === "local" ? fabric.seedKey : await fabric.enroll("holder");
    const other = await fabric.enroll("next-holder");
    const mount = grant => route === "local" ? localMount(fabric, grant, t.signal) : fabric.mount(holder, grant);
    await link(join(fabric.root, "hello"), join(fabric.root, "alias"));
    t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: Date.now() });
    await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "rw", allow: "enrolled", ttlMs: 60_000 });
    async function issue(key, name) {
      const grant = await fabric.post(key, "/v1/files/grants", { export: "fixtures", audience: key.id, job: name, mode: "rw" });
      assert.equal(grant.status, 200, JSON.stringify(grant.body));
      return grant.body;
    }
    const grant = await issue(holder, "job-held");
    const fs = await mount(grant);
    const flags = { read: true, write: true, truncate: false, append: false };
    const claim = file => file.claimMapping({ mount: {}, cache: 1 });
    try {
      const held = await fs.open("/hello", flags);
      if (route !== "local") assert.equal(fs.transfer("/work")?.protocol, route);
      assert.deepEqual(await claim(held), { status: 0 });
      const idle = await fs.open("/hello", flags);
      t.mock.timers.setTime(grant.expiresAt + 30 * 60_000);
      t.mock.timers.tick(60_000);
      await immediate();
      const expiry = `Mount grant for export fixtures and job job-held expired at ${new Date(grant.expiresAt).toISOString()}`;
      await assert.rejects(mount(grant), { code: "EACCES", message: expiry });
      assert.deepEqual(fabric.logs, [expiry]);
      if (route !== "rdma") {
        await assert.rejects(idle.read(0, 5), { code: "EBADF" });
      }
      const next = await fabric.mount(other, await issue(other, "job-next"));
      try {
        const contender = await next.open("/alias", flags);
        assert.equal(next.transfer("/work")?.protocol, rdma ? "rdma" : "tls");
        assert.deepEqual(await claim(contender), { status: 1 });
        await held.write(0, Buffer.from("world"));
        await held.fsync();
        await fs.close();
        assert.deepEqual(await claim(contender), { status: 0 });
        assert.equal(Buffer.from(await contender.read(0, 5)).toString(), "world");
        await contender.close();
      } finally { await next.close(); }
    } finally {
      t.mock.timers.reset();
      await fs.close();
    }
  });
}

// The native engine admits each operation against a deadline on its own monotonic clock, which mocked timers do not move.
// This waits for the grant's real deadline, so it fails if the engine still ends a bound mount with its grant.
test("a native peer mount outlives its bind grant on the engine's own clock", async t => {
  const rdma = await localRdma(t);
  if (!rdma) return;
  const fabric = await openFabric(t, undefined, rdma);
  const member = await fabric.enroll("writer");
  await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "rw", allow: "enrolled", ttlMs: 500 });
  const grant = await fabric.post(member, "/v1/files/grants", { export: "fixtures", audience: member.id, job, mode: "rw" });
  assert.equal(grant.status, 200, JSON.stringify(grant.body));
  const fs = await fabric.mount(member, grant.body);
  try {
    const flags = { read: true, write: true, truncate: false, append: false };
    const held = await fs.open("/hello", flags);
    assert.equal(fs.transfer("/work")?.protocol, "rdma");
    while (Date.now() <= grant.body.expiresAt) await delay(20);
    assert.equal(Buffer.from(await held.read(0, 5)).toString(), "hello");
    await held.write(0, Buffer.from("world"));
    await held.close();
    const reopened = await fs.open("/hello", flags);
    assert.equal(Buffer.from(await reopened.read(0, 5)).toString(), "world");
    await reopened.close();
    await assert.rejects(fabric.mount(member, grant.body), { code: "EACCES" });
  } finally {
    await fs.close();
  }
});

test("an expired file grant names its deadline in the job failure and the exporter log", async t => {
  const fabric = await openFabric(t);
  const { seedKey, authority, address } = fabric;
  const client = new PeerJobClient({ key: seedKey });
  t.after(() => client.close());
  const id = randomUUID();
  const ttlMs = 60_000;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  try {
    await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "ro", allow: "enrolled", ttlMs });
    const grant = await fabric.post(seedKey, "/v1/files/grants", { export: "fixtures", audience: seedKey.id, job: id, mode: "ro" });
    assert.equal(grant.status, 200);
    t.mock.timers.tick(ttlMs);
    const result = await client.submit(address, { kind: "guest", id, grant: authority.issue(authority.self.credential, seedKey.id, "guest-jobs"),
      job: { isolation: "guest", where: { kind: "any" }, command: "true", cpus: 1, memoryMiB: 64,
        mounts: [{ export: "fixtures", at: "/work", mode: "ro" }] }, mountGrants: [grant.body],
    }, { signal: t.signal, onEvent() {} });
    const reason = `Mount grant for export fixtures and job ${id} expired at ${new Date(grant.body.expiresAt).toISOString()}`;
    assert.deepEqual(result.outcome, { status: "lost", provider: seedKey.id, reason });
    assert.deepEqual(fabric.logs, [reason]);
  } finally { t.mock.timers.reset(); }
});

test("a mounted snapshot remains readable after grant expiry", async t => {
  const fabric = await openFabric(t);
  const member = await fabric.enroll("reader");
  const published = await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "ro", allow: "enrolled",
    ttlMs: 60_000, snapshot: true });
  const grant = await fabric.post(member, "/v1/files/grants", { export: "fixtures", audience: member.id, job,
    mode: "ro", snapshot: published.snapshot });
  assert.equal(grant.status, 200);
  const fs = await fabric.mount(member, grant.body);
  t.mock.timers.enable({ apis: ["Date"], now: grant.body.expiresAt });
  try {
    await writeFile(join(fabric.root, "hello"), "new source");
    const file = await fs.open("/hello", { read: true, write: false, truncate: false, append: false });
    assert.equal(Buffer.from(await file.read(0, 16)).toString(), "hello");
    await file.close();
    await assert.rejects(fs.create("/new", 0o644), { code: "EROFS" });
  } finally {
    t.mock.timers.reset();
    await fs.close();
  }
});

for (const loss of ["member removal", "lease expiry"]) {
  test(`an established peer mount ends on ${loss} after grant expiry`, async t => {
    let now = process.hrtime.bigint();
    t.mock.method(process.hrtime, "bigint", () => now);
    let viewError;
    const fabric = await openFabric(t, () => { if (viewError) throw viewError; });
    const member = await fabric.enroll("reader");
    const ttlMs = 60_000;
    t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: Date.now() });
    await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "rw", allow: "enrolled", ttlMs });
    const grant = await fabric.post(member, "/v1/files/grants", { export: "fixtures", audience: member.id, job, mode: "rw" });
    assert.equal(grant.status, 200);
    const fs = await fabric.mount(member, grant.body);
    try {
      t.mock.timers.tick(ttlMs);
      assert.equal((await fs.getattr("/hello")).size, 5);
      if (loss === "member removal") {
        assert.equal(await fabric.authority.revoke(member.id), true);
        t.mock.timers.tick(250);
        await immediate();
      } else {
        viewError = new Error("The seed is unavailable");
        now += 750_000_000n;
        t.mock.timers.tick(250);
        await immediate();
        assert.equal((await fs.getattr("/hello")).size, 5);
        // Past its deadline the mount waits for a fresh view, and it ends once none has come for 15 seconds.
        now += 15_250_000_000n;
      }
      await assert.rejects(fs.getattr("/hello"), { code: "EACCES", message: loss === "member removal" ? /revoked/ : /lease expired/ });
    } finally {
      await fs.close();
      t.mock.timers.reset();
    }
  });
}

for (const route of ["own provider", "pinned TLS peer"]) {
  test(`a mount on the ${route} keeps its files after the exporting provider stalls past the lease deadline`, async t => {
    let now = process.hrtime.bigint();
    t.mock.method(process.hrtime, "bigint", () => now);
    const fabric = await openFabric(t);
    const member = route === "own provider" ? fabric.seedKey : await fabric.enroll("writer");
    await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "rw", allow: "enrolled", ttlMs: 60_000 });
    const grant = await fabric.post(member, "/v1/files/grants", { export: "fixtures", audience: member.id, job, mode: "rw" });
    assert.equal(grant.status, 200, JSON.stringify(grant.body));
    const fs = route === "own provider" ? await localMount(fabric, grant.body, t.signal) : await fabric.mount(member, grant.body);
    try {
      const held = await fs.open("/hello", { read: true, write: true, truncate: false, append: false });
      now += 2_000_000_000n;
      assert.equal((await fs.getattr("/hello")).size, 5);
      await held.write(0, Buffer.from("world"));
      assert.equal(Buffer.from(await held.read(0, 5)).toString(), "world");
      await held.close();
      now += 2_000_000_000n;
      if (route === "own provider") return;
      assert.equal(await fabric.authority.revoke(member.id), true);
      await assert.rejects(fs.getattr("/hello"), { code: "EACCES", message: /revoked/ });
    } finally { await fs.close(); }
  });
}

test("a guest holds 4096 files on its provider's export and a peer export", {
  skip: needsFederationBuild || (process.platform !== "linux" || process.arch !== "arm64") && "needs an ARM64 Linux C compiler",
}, async t => {
  const fabric = await openFabric(t);
  const fixtures = join(fabric.root, "files");
  await mkdir(fixtures);
  await run("cc", ["-static", "-O2", "-Wall", "-Wextra", "-Werror", "-o", join(fabric.root, "hold-files"),
    fileURLToPath(new URL("./fixtures/hold-export-files.c", import.meta.url))]);
  for (let start = 0; start < 4096; start += 64) {
    await Promise.all(Array.from({ length: 64 }, (_, offset) => {
      const index = start + offset;
      return writeFile(join(fixtures, String(index)), String(index) + "\n");
    }));
  }
  const { machine, kernel } = await prepareWasm();

  for (const [name, protocol] of [["own provider", null], ["pinned TLS peer", "tls"], ["native peer", "rdma"]]) {
    await t.test(name, async t => {
      let owner = fabric;
      if (protocol === "rdma") {
        const rdma = await localRdma(t);
        if (!rdma) return;
        owner = await openFabric(t, undefined, rdma);
      }
      const key = protocol ? await owner.enroll("reader") : owner.seedKey;
      if (!owner.files.list().length) {
        await owner.files.publish({ name: "fixtures", directory: fabric.root, mode: "ro", allow: "enrolled", ttlMs: 600_000 });
      }
      const grant = await owner.post(key, "/v1/files/grants", { export: "fixtures", audience: key.id, job, mode: "ro" });
      assert.equal(grant.status, 200, JSON.stringify(grant.body));
      const vm = await machine.boot({ kernel, cpus: 1, memoryMiB: 256, signal: t.signal });
      try {
        const fs = protocol ? await owner.mount(key, grant.body) : await localMount(owner, grant.body, t.signal);
        try {
          await vm.mount("/work", fs, { readOnly: true });
          const result = await vm.exec("/work/hold-files", [], { signal: t.signal, user: "root" });
          assert.equal(result.exitCode, 0, result.stderr);
          assert.equal(result.stdout, "Held and closed 4096 export files\n");
          assert.equal("transfer" in fs ? fs.transfer("/work")?.protocol : null, protocol);
        } finally {
          await fs.close();
        }
      } finally {
        await vm.stop();
      }
    });
  }
});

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
  const fs = await fabric.mount(member, grant.body);
  try {
    const attr = await fs.getattr("/hello");
    assert.equal(attr.type, "file");
    assert.equal(attr.size, 5);
    const directories = {
      paged: Array.from({ length: 330 }, (_, index) => `${String(index).padStart(3, "0")}-${"a".repeat(214)}`),
      wide: Array.from({ length: 2000 }, (_, index) => `file-${String(index).padStart(4, "0")}`),
    };
    for (const [name, names] of Object.entries(directories)) {
      const directory = join(fabric.root, name);
      await mkdir(directory);
      for (const name of names) await writeFile(join(directory, name), "");
      assert.deepEqual((await fs.readdir(`/${name}`)).map(entry => entry.name).sort(), names);
    }
  } finally { await fs.close(); }
});

test("an abandoned directory reply frees its JavaScript owner slot without unmounting", async t => {
  const fabric = await openFabric(t);
  const member = await fabric.enroll("paged-reader");
  await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "ro", allow: [member.id], ttlMs: 60_000 });
  const grant = await fabric.post(member, "/v1/files/grants", { export: "fixtures", audience: member.id, job, mode: "ro" });
  assert.equal(grant.status, 200);
  await mkdir(join(fabric.root, "many"));
  await Promise.all(Array.from({ length: 650 }, (_, i) => writeFile(join(fabric.root, "many", `${i}-${"a".repeat(220)}`), "")));
  const signal = t.signal;
  const session = { peer: member.id, frames: { signal, retain: () => () => {} }, admissions: new LeaseAdmissions() };
  const handle = (operation, stream, handle = 0, body = Buffer.alloc(0), requested = 0) =>
    fabric.files.handlePeer(session, { operation, stream, handle, requested, offset: 0n }, body, signal);
  for (const scope of [11, 12]) {
    const mounted = await handle(peerOperation.mount, scope, 0, Buffer.from(JSON.stringify(grant.body)));
    assert.deepEqual(JSON.parse(mounted.body.toString()), { result: null });
  }
  const post = async (operation, scope, ticket, body, output) => {
    const reply = await handle(operation, scope, ticket, body,
      operation === peerOperation.filesystemPageRelease ? 0 : peerSmallBytes);
    assert.equal(reply.error, undefined);
    if (reply.body) output.set(reply.body);
    return reply.body?.byteLength ?? 0;
  };
  // Keep another mount's ticket occupied while exceeding the owner's eight slots with cancelled listings.
  const request = Buffer.from(encodePeerPath("readdir", ["/many"]));
  const output = Buffer.alloc(peerSmallBytes);
  const length = await post(peerOperation.path, 12, 0, request, output);
  const keeper = decodePeerFilesystemPage(output.subarray(0, length));
  assert.ok(keeper.ticket);
  for (let attempt = 0; attempt < 3; attempt++) await checkDirectoryCancellation(post, 11, 12);
  assert.deepEqual(await handle(peerOperation.filesystemPageRelease, 11, keeper.ticket), {});
  const continuation = await handle(peerOperation.path, 12, keeper.ticket, Buffer.alloc(0), peerSmallBytes);
  assert.equal(decodePeerFilesystemPage(continuation.body).ticket, keeper.ticket);
  await handle(peerOperation.unmount, 12);
  const afterUnmount = await handle(peerOperation.path, 12, keeper.ticket, Buffer.alloc(0), peerSmallBytes);
  assert.equal(decodePeerFilesystemPage(afterUnmount.body).ticket, 0);
  await handle(peerOperation.unmount, 11);
});

test("a mount cancelled before its handler starts does not retain its peer session", async t => {
  const fabric = await openFabric(t);
  const member = await fabric.enroll("cancelled-reader");
  await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "ro", allow: [member.id], ttlMs: 60_000 });
  const grant = await fabric.post(member, "/v1/files/grants", { export: "fixtures", audience: member.id, job, mode: "ro" });
  assert.equal(grant.status, 200);

  const [socket, sender] = duplexPair();
  const completed = Promise.withResolvers();
  let session;
  const frames = new PeerFrames(socket, false, async (header, body, signal) => {
    const reply = await fabric.files.handlePeer(session, header, body, signal);
    if (header.operation === peerOperation.mount) completed.resolve({ reply, cancelled: signal.aborted });
    return reply;
  });
  session = { peer: member.id, frames, admissions: new LeaseAdmissions() };
  t.after(() => { frames.close(); sender.destroy(); });
  sender.resume();
  const body = Buffer.from(JSON.stringify(grant.body));
  const header = (sequence, operation, length) => Buffer.from(encodePeerHeader({
    sequence, request: sequence, direction: 0, operation, stream: 1, handle: 0, offset: 0n, requested: 0,
    length, error: 0, serviceNs: 0n, readNs: 0n, verifyNs: 0n, tag: new Uint8Array(16),
  }));
  // Both ordinary frames arrive in one read. Reset runs before the deferred mount handler starts.
  sender.write(Buffer.concat([header(1n, peerOperation.mount, body.length), body, header(2n, peerOperation.reset, 0)]));
  const result = await completed.promise;
  assert.equal(result.cancelled, true);
  assert.ok(JSON.parse(Buffer.from(result.reply.body).toString()).error, "a cancelled mount must be refused");
  // Let the frame handler's completion return its own credit; a leaked mount would still retain the session.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(frames.idle, true);
});

test("file grants name the refusal for an unknown export, the wrong mode, the wrong recipient, expiry, and revocation", async t => {
  const fabric = await openFabric(t);
  const allowed = await fabric.enroll("allowed");
  const other = await fabric.enroll("other");
  await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "ro", allow: [allowed.id], ttlMs: 60_000 });
  await fabric.files.publish({ name: "brief", directory: fabric.root, mode: "rw", allow: [allowed.id], ttlMs: 60_000 });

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
  await assert.rejects(fabric.mount(other, issued.body), /wrong recipient/);

  const expiring = await fabric.post(allowed, "/v1/files/grants", { export: "brief", audience: allowed.id, job, mode: "rw" });
  assert.equal(expiring.status, 200);
  t.mock.timers.enable({ apis: ["Date"], now: expiring.body.expiresAt });
  try { await assert.rejects(fabric.mount(allowed, expiring.body), { code: "EACCES", message: /expired/i }); }
  finally { t.mock.timers.reset(); }

  const alive = await fabric.post(allowed, "/v1/files/grants", { export: "fixtures", audience: allowed.id, job: "job-two", mode: "ro" });
  assert.equal(alive.status, 200);
  assert.equal(await fabric.authority.revoke(allowed.id), true);
  await assert.rejects(fabric.mount(allowed, alive.body), /Mount member revoked/);
  const revokedRequest = await fabric.post(allowed, "/v1/files/grants", { export: "fixtures", audience: allowed.id, job: "job-three", mode: "ro" });
  assert.equal(revokedRequest.status, 403);
  assert.equal(revokedRequest.body.error, "revoked member");
});

test("a file grant can mount again after close until expiry or unpublication", async t => {
  const fabric = await openFabric(t);
  const member = fabric.seedKey;
  await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "ro", allow: [member.id], ttlMs: 60_000 });
  const grant = await fabric.post(member, "/v1/files/grants", { export: "fixtures", audience: member.id, job, mode: "ro" });
  assert.equal(grant.status, 200);
  for (let index = 0; index < 2; index++) {
    const mount = await fabric.mount(member, grant.body);
    try { assert.equal((await mount.getattr("/hello")).size, 5); }
    finally { await mount.close(); }
  }
  // Deadline checks must refuse immediately even before the cleanup timer has run.
  t.mock.timers.enable({ apis: ["Date"], now: grant.body.expiresAt });
  try { await assert.rejects(fabric.files.openLocal(grant.body, t.signal), /Mount grant .* expired at/); }
  finally { t.mock.timers.reset(); }
  assert.equal(fabric.files.unpublish("fixtures"), true);
  await assert.rejects(fabric.mount(member, grant.body), /unknown export/);
});

for (const action of ["unpublish", "close"]) {
  test(`a pending file grant cannot outlive export ${action}`, async t => {
    const reading = Promise.withResolvers(), resume = Promise.withResolvers();
    t.after(() => resume.resolve());
    let reads = 0;
    const fabric = await openFabric(t, () => {
      if (++reads === 2) { reading.resolve(); return resume.promise; }
    });
    await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "ro", allow: "enrolled", ttlMs: 60_000 });
    const pending = fabric.post(fabric.seedKey, "/v1/files/grants", {
      export: "fixtures", audience: fabric.seedKey.id, job, mode: "ro",
    });
    await reading.promise;
    if (action === "close") await fabric.files.close();
    else {
      assert.equal(await fabric.files.withdraw("fixtures"), true);
      await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "ro", allow: "enrolled", ttlMs: 60_000 });
    }
    resume.resolve();
    const refused = await pending;
    assert.equal(refused.status, 404);
    assert.equal(refused.body.error, "unknown export");
  });
}

// A job's own-provider mount waited for every filesystem call it had started before closing its files, and the job's
// slot and RAM waited for that. A call that never returned held them after the VM was gone.
test("closing a local mount returns after its teardown bound while a filesystem call never returns", { timeout: 30_000 }, async t => {
  const fabric = await openFabric(t);
  await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "ro", allow: [fabric.seedKey.id], ttlMs: 60_000 });
  const grant = await fabric.post(fabric.seedKey, "/v1/files/grants", { export: "fixtures", audience: fabric.seedKey.id, job, mode: "ro" });
  assert.equal(grant.status, 200);
  const mount = await fabric.files.openLocal(grant.body, t.signal);

  // One host call that does not return until the test lets it, as on a hung disk, and a file whose close is seen.
  const { lstat, open } = fsPromises;
  const entered = Promise.withResolvers();
  const returns = Promise.withResolvers();
  const fileClosed = Promise.withResolvers();
  let fileOpen = false;
  fsPromises.lstat = (path, ...rest) => {
    if (!String(path).endsWith("/stuck")) return lstat(path, ...rest);
    entered.resolve();
    return returns.promise.then(() => lstat(path, ...rest));
  };
  fsPromises.open = async (path, ...rest) => {
    const handle = await open(path, ...rest);
    if (String(path).endsWith("/hello")) {
      fileOpen = true;
      const close = handle.close.bind(handle);
      handle.close = () => close().finally(() => {
        fileOpen = false;
        fileClosed.resolve();
      });
    }
    return handle;
  };
  syncBuiltinESMExports();
  t.after(() => {
    Object.assign(fsPromises, { lstat, open });
    syncBuiltinESMExports();
  });
  await mount.execute({ op: "open", args: ["/hello", { read: true, write: false, truncate: false, append: false }] });
  assert.equal(fileOpen, true);
  // The fixture's cleanup waits for every call, so the stuck one returns however the test ends.
  try {
    const stuck = mount.execute({ op: "getattr", args: ["/stuck"] }).catch(error => error);
    await entered.promise;

    t.mock.timers.enable({ apis: ["setTimeout"] });
    let closed = false;
    const closing = mount.close().then(() => { closed = true; });
    for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, false);
    t.mock.timers.tick(mountTeardownMs);
    t.mock.timers.reset();
    for (let turn = 0; turn < 20 && !closed; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, true);
    await closing;
    // The open file belongs to the mount until the stuck call returns. Then the mount closes it.
    assert.equal(fileOpen, true);
    returns.resolve();
    assert.equal((await stuck).code, "ENOENT");
    await fileClosed.promise;
  } finally { returns.resolve(); }
});

test("two sessions each keep their own open file on one export", async t => {
  const fabric = await openFabric(t);
  const member = await fabric.enroll("reader");
  await writeFile(join(fabric.root, "mine"), "exporter");
  await writeFile(join(fabric.root, "theirs"), "member");
  await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "rw", allow: [member.id], ttlMs: 60_000 });
  const mounted = [];
  t.after(() => Promise.all(mounted.map(fs => fs.close().catch(() => {}))));
  async function mount(key, name) {
    const grant = await fabric.post(key, "/v1/files/grants", { export: "fixtures", audience: key.id, job: name, mode: "rw" });
    assert.equal(grant.status, 200, JSON.stringify(grant.body));
    const fs = await fabric.mount(key, grant.body);
    mounted.push(fs);
    return fs;
  }
  // The exporter mounts its own export through a session to itself, as its own guest does.
  const own = await mount(fabric.seedKey, "job-own");
  const other = await mount(member, "job-other");
  const flags = { read: true, write: true, truncate: false, append: false };
  const mine = await own.open("/mine", flags);
  const theirs = await other.open("/theirs", flags);
  const text = async file => Buffer.from(await file.read(0, 16)).toString();
  assert.equal(await text(mine), "exporter");
  assert.equal(await text(theirs), "member");
  await theirs.write(0, Buffer.from("MEMBER"));
  assert.equal(await text(mine), "exporter");
  await theirs.close();
  assert.equal(await text(mine), "exporter");
  await mine.close();
  assert.equal(await readFile(join(fabric.root, "theirs"), "utf8"), "MEMBER");
  assert.equal(await readFile(join(fabric.root, "mine"), "utf8"), "exporter");
});

for (const table of ["TypeScript", "native"]) {
  test(`the exporter's own mount, a member's mount and a second mount of the member's each claim a mapping as another page cache (${table} table)`, async t => {
    const engine = table === "native" ? await nativePeer(t.signal) : undefined;
    if (table === "native" && !engine) return t.skip("needs the native peer engine");
    const fabric = await openFabric(t, undefined, undefined, engine);
    const [member, lost] = [await fabric.enroll("reader"), await fabric.enroll("lost")];
    await writeFile(join(fabric.root, "index"), "pages");
    await link(join(fabric.root, "index"), join(fabric.root, "index-link"));
    await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "rw", allow: [member.id, lost.id], ttlMs: 60_000 });
    const grant = async (key, name) => {
      const issued = await fabric.post(key, "/v1/files/grants", { export: "fixtures", audience: key.id, job: name, mode: "rw" });
      assert.equal(issued.status, 200, JSON.stringify(issued.body));
      return issued.body;
    };
    const mounted = [];
    t.after(() => Promise.all(mounted.map(fs => fs.close().catch(() => {}))));
    const peer = async (key, name) => { const fs = await fabric.mount(key, await grant(key, name)); mounted.push(fs); return fs; };
    const local = await fabric.files.openLocal(await grant(fabric.seedKey, "job-own"), t.signal);
    const own = { ...filesystemFromOperations((op, args) => local.execute({ op, args }), t.signal), close: local.close };
    mounted.push(own);
    const [far, alias, gone] = [await peer(member, "job-peer"), await peer(member, "job-alias"), await peer(lost, "job-lost")];
    const flags = { read: true, write: true, truncate: false, append: false };
    const claim = file => file.claimMapping({ mount: {}, cache: 1 });
    const [first, second] = [await own.open("/index", flags), await own.open("/index", flags)];
    const [theirs, aliased, dying] = [await far.open("/index-link", flags), await alias.open("/index", flags), await gone.open("/index", flags)];

    assert.deepEqual(await claim(first), { status: 0 });
    assert.deepEqual(await claim(second), { status: 0 }, "a second open file of the same page cache");
    assert.deepEqual(await claim(theirs), { status: 1 }, "the peer route reaches the same owner, through a hard link too");
    await first.close();
    assert.deepEqual(await claim(theirs), { status: 1 }, "each open file keeps its claim to its own close");
    await second.close();
    assert.deepEqual(await claim(theirs), { status: 0 }, "the last close hands the file to the peer");
    const again = await own.open("/index", flags);
    assert.deepEqual(await claim(again), { status: 1 }, "the exporter's own mount now waits");
    assert.deepEqual(await claim(aliased), { status: 1 }, "a second mount by the same member is another page cache");
    await theirs.close();
    assert.deepEqual(await claim(dying), { status: 0 });
    assert.deepEqual(await claim(again), { status: 1 });
    fabric.drop(lost);
    while ((await claim(again)).status === 1) await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(claim(dying));
    assert.deepEqual(await claim(aliased), { status: 1 });
  });
}

for (const table of ["TypeScript", "native"]) {
  test(`one file published twice by one export owner has one mapping claim (${table} table)`, async t => {
    const engine = table === "native" ? await nativePeer(t.signal) : undefined;
    if (table === "native" && !engine) return t.skip("needs the native peer engine");
    const fabric = await openFabric(t, undefined, undefined, engine);
    const member = await fabric.enroll("reader");
    const aliases = join(fabric.dir, "aliases");
    await mkdir(aliases);
    await writeFile(join(fabric.root, "index"), "pages");
    await link(join(fabric.root, "index"), join(aliases, "same-file"));
    for (const [name, directory] of [["fixtures", fabric.root], ["aliases", aliases]]) {
      await fabric.files.publish({ name, directory, mode: "rw", allow: [member.id], ttlMs: 60_000 });
    }
    const mounted = [];
    t.after(() => Promise.all(mounted.map(fs => fs.close().catch(() => {}))));
    const peer = async (name, job) => {
      const issued = await fabric.post(member, "/v1/files/grants", { export: name, audience: member.id, job, mode: "rw" });
      assert.equal(issued.status, 200, JSON.stringify(issued.body));
      const fs = await fabric.mount(member, issued.body);
      mounted.push(fs);
      return fs;
    };
    const [published, alias, third] = [await peer("fixtures", "job-a"), await peer("aliases", "job-b"), await peer("fixtures", "job-c")];
    const flags = { read: true, write: true, truncate: false, append: false };
    const claim = file => file.claimMapping({ mount: {}, cache: 1 });
    const [first, second, spare] = [await published.open("/index", flags), await alias.open("/same-file", flags), await third.open("/index", flags)];

    assert.deepEqual(await claim(first), { status: 0 });
    assert.deepEqual(await claim(second), { status: 1 }, "the same file under another publication of this owner");
    fabric.files.unpublish("aliases");
    assert.deepEqual(await claim(spare), { status: 1 }, "unpublishing the alias left the holder its claim");
    await first.close();
    assert.deepEqual(await claim(spare), { status: 0 }, "the last close hands the file over");
  });
}

test("an enrolled provider shares locks across TLS exports and uses the native table when available", {
  skip: unixSocketUnavailable || needsFederationBuild,
}, async t => {
  const { path: addon, reason } = await resolveNative("fabric-peer-link", { base: nativeAssetBase, signal: t.signal });
  let engine;
  if (addon) {
    try {
      engine = loadPeerEngine(addon);
    } catch (error) {
      if (process.platform !== "linux" || error.code !== "ERR_DLOPEN_FAILED" ||
          !/^(libibverbs|librdmacm)\.so\.1: cannot open shared object file: No such file or directory$/.test(error.message)) throw error;
      t.diagnostic(error.message);
    }
  } else t.diagnostic(reason);
  const directory = await mkdtemp(join(tmpdir(), "fabric-startup-locks-"));
  const root = join(directory, "shared"), home = join(directory, "provider");
  const aliasRoot = join(directory, "alias");
  await mkdir(root);
  await mkdir(aliasRoot);
  const file = join(root, "index");
  await writeFile(file, "pages");
  await link(file, join(aliasRoot, "same-file"));
  const lock = { type: 1, block: false, start: 0, length: 0, procId: 1 };
  const requests = [encodePeerPath("claimMapping", ["1", { cache: 1 }]), encodePeerPath("lockFile", ["1", lock])];
  const execArgv = [];
  if (engine) {
    const preload = join(directory, "native-contender.mjs");
    await writeFile(preload, `import { createRequire } from "node:module";
const engine = createRequire(import.meta.url)(${JSON.stringify(addon)});
const requests = ${JSON.stringify(requests.map(bytes => [...bytes]))}.map(bytes => Buffer.from(bytes));
process.on("message", ({ device, inode }) => {
  const owner = engine.newLockOwner();
  try {
    process.send(requests.map(request => engine.fileLock(owner, BigInt(device), BigInt(inode), true, request).status));
  } finally { engine.releaseFileLocks(owner, 1); }
});`);
    execArgv.push("--import", preload);
  }
  const provider = fork(mainModule, ["up", "--listen", "127.0.0.1:0", "--no-announce", "--memory-floor-mib", "20480"], {
    execArgv, env: { ...process.env, FABRIC_HOME: home }, stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const exited = once(provider, "exit");
  t.after(async () => {
    provider.kill("SIGTERM");
    if (provider.connected) provider.disconnect();
    await exited;
    await rm(directory, { recursive: true, force: true });
  });
  let output = "", diagnostic = "";
  provider.stderr.setEncoding("utf8").on("data", chunk => { diagnostic += chunk; });
  const ready = Promise.withResolvers();
  provider.stdout.setEncoding("utf8").on("data", chunk => {
    output += chunk;
    if (/^Fabric .* at https:\/\/127\.0\.0\.1:\d+\r?\n/m.test(output)) ready.resolve();
  });
  const failed = exited.then(([code, signal]) => { throw new Error(`Provider stopped (${signal ?? code}). ${diagnostic.trim()}`); });
  await Promise.race([ready.promise, failed]);
  const { self } = await localControl(home, "GET", "/", membershipWire.local);
  const key = await providerIdentity(home);
  const other = await providerIdentity(join(directory, "member"));
  const invite = await localControl(home, "POST", "/invite", membershipWire.invite, { scopes: ["guest-jobs"] });
  await redeemInvite(invite, self, { id: other.id, url: "https://127.0.0.1:9" }, "contender", other);
  const { response } = await publishExport(home, { name: "fixtures", directory: root, mode: "rw", allow: "enrolled", ttlMs: 60_000 });
  const { response: aliasResponse } = await publishExport(home, { name: "alias", directory: aliasRoot, mode: "rw", allow: "enrolled", ttlMs: 60_000 });
  t.after(() => { response.destroy(); aliasResponse.destroy(); });
  async function connectMount(member, name) {
    const session = new PeerSessions({ key: member, localLinks: [], admit: async () => false, handle: async () => ({}) });
    t.after(() => session.close());
    const issued = await document(await pinnedRequest(self, "/v1/files/grants", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ export: name, audience: member.id, job, mode: "rw" }),
    }, member));
    assert.equal(issued.status, 200, JSON.stringify(issued.body));
    return openPeerMount(session, self, issued.body, issued.body, t.signal);
  }
  const mount = await connectMount(key, "fixtures");
  const alias = await connectMount(other, "alias");
  const flags = { read: true, write: true, append: false, truncate: false };
  try {
    const opened = await mount.open("/index", flags);
    const next = await alias.open("/same-file", flags);
    const { dev, ino } = await stat(file, { bigint: true });
    const contend = async () => {
      const answer = once(provider, "message", { signal: t.signal });
      provider.send({ device: String(dev), inode: String(ino) });
      return (await Promise.race([answer, failed]))[0];
    };
    assert.equal(mount.transfer("/shared")?.protocol, "tls");
    assert.equal(alias.transfer("/alias")?.protocol, "tls");
    assert.deepEqual(await opened.claimMapping({ mount: {}, cache: 1 }), { status: 0 });
    assert.deepEqual(await opened.lock(lock), { status: 0 });
    assert.deepEqual(await next.claimMapping({ mount: {}, cache: 1 }), { status: 1 });
    assert.deepEqual(await next.lock(lock), { status: 1 });
    if (engine) assert.deepEqual(await contend(), [1, 1]);
    await opened.close();
    if (engine) assert.deepEqual(await contend(), [0, 0]);
    assert.deepEqual(await next.claimMapping({ mount: {}, cache: 1 }), { status: 0 });
    assert.deepEqual(await next.lock(lock), { status: 0 });
    await next.close();
    if (engine) t.diagnostic("TLS mounts and the native contender used the same lock table");
  } finally {
    await Promise.all([mount.close(), alias.close()]);
  }
});

test("over a peer session a walk of any depth and an open with its attributes are one exchange each", async t => {
  const fabric = await openFabric(t);
  const member = await fabric.enroll("reader");
  const deep = ["d1", "d2", "d3", "d4", "d5", "d6", "d7"];
  await mkdir(join(fabric.root, ...deep), { recursive: true });
  await writeFile(join(fabric.root, ...deep, "leaf"), "leaf");
  await symlink("d1", join(fabric.root, "link"));
  await fabric.files.publish({ name: "fixtures", directory: fabric.root, mode: "rw", allow: [member.id], ttlMs: 60_000 });
  const grant = await fabric.post(member, "/v1/files/grants", { export: "fixtures", audience: member.id, job, mode: "rw" });
  assert.equal(grant.status, 200, JSON.stringify(grant.body));
  let session;
  const fs = await fabric.mount(member, grant.body, connected => { session = connected; });
  t.after(() => fs.close().catch(() => {}));
  const exchanges = async run => {
    for (const forget of session.pathRecalls.values()) forget();
    fabric.served.length = 0;
    const value = await run();
    return { value, served: [...fabric.served] };
  };
  const getattrs = async (base, names) => {
    const found = [];
    for (let at = base, i = 0; i < names.length; i++) {
      at = at === "/" ? `/${names[i]}` : `${at}/${names[i]}`;
      try { found.push(await fs.getattr(at)); }
      catch (error) { if (!found.length) throw error; break; }
      if (found.at(-1).type !== "dir") break;
    }
    return found;
  };
  for (const [base, names] of [["/", ["hello"]], ["/", ["d1", "d2", "d3"]], ["/", [...deep, "leaf"]], ["/d1/d2/d3", ["d4", "d5"]],
    ["/", ["d1", "d2", "missing", "x"]], ["/", ["hello", "x"]], ["/", ["link", "d2"]]]) {
    const walked = await exchanges(() => fs.walk(base, names));
    assert.deepEqual(walked.served, ["path:6"], `${base} ${names.join("/")}`);
    assert.deepEqual(walked.value, await getattrs(base, names));
  }
  const missing = await exchanges(() => fs.walk("/", ["missing"]).catch(error => error.code));
  assert.deepEqual(missing, { value: "ENOENT", served: ["path:6"] });
  assert.equal(await fs.walk("/link", ["d2"]).catch(error => error.code), "ELOOP");

  const flags = { read: true, write: false, truncate: false, append: false };
  const opened = await exchanges(() => fs.openAttr(`/${deep.join("/")}/leaf`, flags));
  assert.deepEqual(opened.served, ["path:3"]);
  assert.deepEqual({ ...opened.value.attr, atimeMs: 0 }, { ...(await fs.getattr(`/${deep.join("/")}/leaf`)), atimeMs: 0 });
  assert.equal(Buffer.from(await opened.value.file.read(0, 16)).toString(), "leaf");
  await opened.value.file.close();
  const truncated = await exchanges(() => fs.openAttr("/hello", { read: false, write: true, truncate: true, append: false }));
  assert.deepEqual(truncated.served, ["path:3"]);
  assert.equal(truncated.value.attr.size, 0, "the attributes after truncation");
  assert.deepEqual(truncated.value.attr, await truncated.value.file.getattr());
  await truncated.value.file.close();
  await writeFile(join(fabric.root, "next"), "replacement");
  await rename(join(fabric.root, "next"), join(fabric.root, "hello"));
  const replaced = await fs.openAttr("/hello", flags);
  assert.equal(replaced.attr.size, "replacement".length, "the file at the name when it opens");
  await replaced.file.close();
  for (const path of ["/d1", "/link", "/missing"]) {
    assert.equal(await fs.openAttr(path, flags).catch(error => error.code), await fs.open(path, flags).catch(error => error.code), path);
  }
});

async function twoMembers(t, directories = ["", ""], receive) {
  const fabric = await openFabric(t, undefined, undefined, undefined, receive);
  await mkdir(join(fabric.root, "a/b/c"), { recursive: true });
  await writeFile(join(fabric.root, "a/b/file"), "one");
  const members = [], mounts = [], sessions = [];
  for (const [index, directory] of directories.entries()) {
    const member = await fabric.enroll(`member-${index}`);
    members.push(member.id);
    const name = `share-${index}`;
    await fabric.files.publish({ name, directory: join(fabric.root, directory), mode: "rw", allow: [member.id], ttlMs: 60_000 });
    const grant = await fabric.post(member, "/v1/files/grants", { export: name, audience: member.id, job: `job-${index}`, mode: "rw" });
    assert.equal(grant.status, 200, JSON.stringify(grant.body));
    const fs = await fabric.mount(member, grant.body, session => sessions.push(session));
    t.after(() => fs.close().catch(() => {}));
    mounts.push(fs);
  }
  const served = async run => {
    fabric.served.length = 0;
    const value = await Promise.resolve(run()).catch(error => error.code);
    return { value, served: fabric.served.length };
  };
  return { ...fabric, mounts, members, sessions, exchanges: served };
}

test("a peer mount asks once for the directories and missing names of a path, and always for files", async t => {
  const { mounts: [fs], exchanges } = await twoMembers(t);
  await fs.walk("/", ["a", "b", "c"]);
  assert.equal((await exchanges(() => fs.walk("/", ["a", "b", "c"]))).served, 0);
  assert.equal((await exchanges(() => fs.getattr("/a/b"))).served, 0);
  assert.deepEqual(await exchanges(() => fs.walk("/a/b", ["none"])), { value: "ENOENT", served: 1 });
  assert.deepEqual(await exchanges(() => fs.getattr("/a/b/none")), { value: "ENOENT", served: 0 });
  assert.equal((await exchanges(() => fs.walk("/", ["a", "b", "none"]))).value.length, 2);
  for (const size of [3, 5]) {
    const walked = await exchanges(() => fs.walk("/", ["a", "b", "file"]));
    assert.equal(walked.served, 1);
    assert.equal(walked.value.at(-1).size, size);
    const file = await fs.open("/a/b/file", { read: true, write: true, truncate: false, append: false });
    await file.write(0, new TextEncoder().encode("three"));
    await file.close();
  }
  // Its own changes show at once, below a renamed directory too.
  await fs.mkdir("/a/b/none", 0o755);
  assert.equal((await fs.getattr("/a/b/none")).type, "dir");
  await fs.getattr("/a/b/c");
  await fs.rename("/a", "/moved");
  assert.equal(await fs.getattr("/a/b/c").catch(error => error.code), "ENOENT");
  assert.equal((await fs.getattr("/moved/b/c")).type, "dir");
  await fs.remove("/moved/b/c", true);
  assert.equal(await fs.getattr("/moved/b/c").catch(error => error.code), "ENOENT");
});

for (const [name, directories] of [["one directory", ["", ""]], ["a directory inside another export", ["", "a"]]]) {
  test(`a change to names is acknowledged after another member of ${name} forgets the old ones`, async t => {
    const { mounts: [writer, reader], exchanges } = await twoMembers(t, directories);
    const at = path => directories[1] ? path.slice(2) : path;
    const gone = path => reader.getattr(at(path)).catch(error => error.code);
    for (let round = 0; round < 20; round++) {
      assert.equal(await gone("/a/b/new"), "ENOENT");
      assert.equal((await exchanges(() => gone("/a/b/new"))).served, 0, "remembered");
      await writer.mkdir("/a/b/new", 0o755);
      assert.equal((await reader.getattr(at("/a/b/new"))).type, "dir");
      await writer.rename("/a/b/new", "/a/b/other");
      assert.equal(await gone("/a/b/new"), "ENOENT");
      assert.equal((await reader.getattr(at("/a/b/other"))).type, "dir");
      await writer.setattr("/a/b/other", { mode: 0o700 });
      assert.equal((await reader.getattr(at("/a/b/other"))).mode & 0o777, 0o700);
      await writer.remove("/a/b/other", true);
      assert.equal(await gone("/a/b/other"), "ENOENT");
    }
  });
}

test("a change waits for a silent member's remembered names to expire, and the mount stays usable", async t => {
  const { mounts: [writer, reader], members, accepted } = await twoMembers(t);
  assert.equal(await reader.getattr("/new").catch(error => error.code), "ENOENT");
  const { frames } = accepted.get(members[1]);
  t.mock.method(frames, "exchange", () => new Promise(() => {}));
  await writer.mkdir("/new", 0o755);
  assert.equal(frames.exchange.mock.callCount(), 1);
  assert.equal((await reader.getattr("/new").catch(error => error)).type, "dir");
});

test("a peer mount sees a name the owner's host created once what it remembers expires", async t => {
  const { mounts: [fs], root } = await twoMembers(t);
  assert.equal(await fs.getattr("/host").catch(error => error.code), "ENOENT");
  await mkdir(join(root, "host"));
  while (await fs.getattr("/host").catch(error => error.code) === "ENOENT") await delay(20);
  assert.equal((await fs.getattr("/host")).type, "dir");
});

test("a member remembers nothing from an exporter that does not confirm recalls", async t => {
  // An exporter from before recalls ignores what the mount frame says about them.
  const { mounts: [writer, reader], exchanges } = await twoMembers(t, ["", ""], frame =>
    frame.operation === peerOperation.mount ? { ...frame, requested: 0 } : frame);
  const missing = () => reader.getattr("/new").catch(error => error.code);
  assert.equal(await missing(), "ENOENT");
  assert.deepEqual(await exchanges(missing), { value: "ENOENT", served: 1 });
  await writer.mkdir("/new", 0o755);
  assert.equal((await reader.getattr("/new")).type, "dir");
});

test("a member whose session dropped fails instead of answering from memory", async t => {
  const { mounts: [reader], sessions: [session] } = await twoMembers(t);
  assert.equal(await reader.getattr("/new").catch(error => error.code), "ENOENT");
  assert.equal((await reader.getattr("/a/b")).type, "dir");
  session.frames.close(new Error("network dropped"));
  for (const lookup of [() => reader.getattr("/new"), () => reader.getattr("/a/b"), () => reader.walk("/", ["a", "b"])]) {
    await assert.rejects(lookup, error => error.code !== "ENOENT");
  }
});

for (const [name, end] of [
  ["dropped", ({ accepted, members }) => accepted.get(members[1]).frames.close(new Error("network dropped"))],
  ["withdrawn", ({ accepted, members, files, t }) => {
    t.mock.method(accepted.get(members[1]).frames, "exchange", () => new Promise(() => {}));
    void files.withdraw("share-1");
  }],
]) {
  test(`a change waits for what a ${name} mount can still remember`, async t => {
    const fabric = await twoMembers(t);
    const { mounts: [writer, reader] } = fabric;
    assert.equal(await reader.getattr("/new").catch(error => error.code), "ENOENT");
    end({ ...fabric, t });
    await immediate();
    const change = writer.mkdir("/new", 0o755);
    assert.equal(await Promise.race([change, delay(200, "held")]), "held");
    await change;
  });
}
