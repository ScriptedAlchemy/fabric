import assert from "node:assert/strict";
import { once } from "node:events";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pinnedRequest, readMembershipBody } from "@fabric/contract/membership-tls";
import { PeerSessions } from "@fabric/peer";
import { PeerFrames } from "@fabric/peer/frames";
import { LeaseAdmissions } from "@fabric/peer/lease";
import { decodePeerFilesystemPage, encodePeerHeader, encodePeerPath, peerOperation, peerSmallBytes } from "@fabric/contract/peer";
import { openPeerMount } from "@fabric/client/peer-mount";
import { createFileExports, mountTeardownMs } from "@fabric/provider/file-exports";
import { computeMembership } from "@fabric/provider/membership-service";
import { MemberStore } from "@fabric/provider/membership-store";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { createWorkspaceServer } from "@fabric/provider/workspace-provider";
import { guestArchitecture } from "@fabric/contract";
import { checkDirectoryCancellation } from "./fixtures/peer-directory-cancellation.mjs";

const job = "job-one";

async function document(response) {
  const text = new TextDecoder().decode(await readMembershipBody(response, 64 * 1024));
  return { status: response.statusCode, body: JSON.parse(text) };
}

async function openFabric(t, beforeMemberView = () => {}) {
  const dir = await mkdtemp(join(tmpdir(), "fabric-files-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "fixtures");
  await mkdir(root);
  await writeFile(join(root, "hello"), "hello");
  const seedKey = await providerIdentity(join(dir, "seed"));
  const authority = await MemberStore.open(join(dir, "authority.json"), seedKey.id, "seed", "files");
  let address;
  const files = await createFileExports({
    exporter: seedKey.id,
    home: join(dir, "seed"),
    origin: () => address.url,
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
      schema: 1, id: seedKey.id, name: "seed", platform: process.platform, architecture: guestArchitecture(process.arch), workspaces: ["work"],
      release: { name: `fabric_${hash}`, publisher: seedKey.id, version: "0.0.0", artifactManifest: hash },
      backends: [{ kind: "wasm", cost: "emulated", wasmKernel: hash, jit: false }],
      unavailable: [], limits: { cores: 1, capacitySlots: 1, maxGuestMemoryMiB: 64, maxSeconds: 10 },
    }),
    offer: () => ({ provider: seedKey.id, freeCores: 1, freeSlots: 1, freeMemoryMiB: 64, freeGuestBudgetMiB: 64, at: Date.now() }),
  });
  const server = await createWorkspaceServer({
    membership, files, providerId: seedKey.id, name: "seed", workspaces: { work: dir }, cpus: 1,
    tls: { cert: seedKey.cert, key: seedKey.key, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" },
    startGuest: () => { throw new Error("This test does not run guests"); },
  });
  // Each command the exporter answers, by operation: a remote member pays one round trip for each.
  const served = [];
  const accepting = new PeerSessions({ key: seedKey, localLinks: [], admit: async () => true, handle: (session, frame, body, signal) => {
    served.push(frame.operation === peerOperation.path && !frame.handle ? `path:${body[0]}` : `op:${frame.operation}`);
    return files.handlePeer(session, frame, body, signal);
  } });
  const senders = new Map();
  server.on("upgrade", (request, socket, head) => { void accepting.accept(request, socket, head); });
  t.after(async () => {
    accepting.close();
    for (const sender of senders.values()) sender.close();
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

  async function mount(key, grant) {
    let sender = senders.get(key.id);
    if (!sender) {
      sender = new PeerSessions({ key, localLinks: [], admit: async () => false, handle: async () => ({}) });
      senders.set(key.id, sender);
    }
    return openPeerMount(sender, address, grant, grant, t.signal);
  }
  return { root, files, seedKey, authority, enroll, post, mount, served };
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
  await assert.rejects(fabric.mount(other, issued.body), /wrong recipient/);

  const expiring = await fabric.post(allowed, "/v1/files/grants", { export: "brief", audience: allowed.id, job, mode: "rw" });
  assert.equal(expiring.status, 200);
  await delay(40);
  await assert.rejects(fabric.mount(allowed, expiring.body), { code: "EACCES" });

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
  try { await assert.rejects(fabric.files.openLocal(grant.body, t.signal), /expired grant/); }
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
      assert.equal(fabric.files.unpublish("fixtures"), true);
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
  const fs = await fabric.mount(member, grant.body);
  t.after(() => fs.close().catch(() => {}));
  const exchanges = async run => {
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
