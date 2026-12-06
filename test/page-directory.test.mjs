import assert from "node:assert/strict";
import { once } from "node:events";
import { duplexPair } from "node:stream";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { openGroupPeer } from "../federation/fabric/group-peer.mjs";
import { openPeer } from "../federation/fabric/transport.mjs";
import { routePages } from "../federation/fabric/page-directory.mjs";
import { joinGroup } from "../federation/fabric/group.mjs";
import { packMemberModels, unpackMemberModels } from "../federation/member-model.mjs";

const hello = 0x554b4603;
function endpoint([peer, router] = duplexPair()) {
  return { router, peer,
    send(op, bytes = Buffer.alloc(0), page = 0) {
      const h = Buffer.alloc(8);
      h.writeUInt32BE(op);
      h.writeUInt32BE(page, 4);
      peer.write(h);
      if (bytes.length) peer.write(bytes);
    },
    async take(op, payload = 0, page = 0) {
      const size = 8 + payload;
      const chunks = [];
      let remaining = size;
      while (remaining) {
        if (!peer.readableLength) { await once(peer, "readable"); continue; }
        const chunk = peer.read(Math.min(remaining, peer.readableLength));
        chunks.push(chunk);
        remaining -= chunk.length;
      }
      const bytes = Buffer.concat(chunks, size);
      assert.equal(bytes.readUInt32BE(), op);
      assert.equal(bytes.readUInt32BE(4), page);
      return bytes.subarray(8);
    },
  };
}
async function handshake(root, a, b, unit = 65536n, size = 131072n) {
  for (const e of [b, root, a]) {
    const layout = Buffer.alloc(24);
    layout.writeBigUInt64BE(unit); layout.writeBigUInt64BE(size, 8);
    layout.writeBigUInt64BE(BigInt(e === root), 16);
    e.send(hello, layout);
  }
  await Promise.all([root, a, b].map(e => e.take(hello, 24)));
}

test("directory upgrades a resident writer after revoking other readers and returns its dirty bytes on recall", async () => {
  const [root, a, b] = Array.from({ length: 3 }, endpoint);
  const participant = [root, a, b];
  const routing = routePages(root.router, [a.router, b.router]);
  await handshake(root, a, b);
  const block = Buffer.from([0, 0, 0, 2, 13, 17]);
  const dirty = Buffer.from([0, 0, 0, 2, 29, 42]);
  const compressed = 0x80000000;
  a.send(1); await root.take(1);
  root.send(compressed + 3, block);
  assert.deepEqual(await a.take(compressed + 3, block.length), block);
  b.send(1);
  assert.deepEqual(await b.take(compressed + 3, block.length), block);
  a.send(2);
  await b.take(9);
  assert.equal(a.peer.readableLength, 0);
  await root.take(2);
  root.send(5);
  b.send(12);
  await a.take(5);
  b.send(1);
  await a.take(7);
  a.send(compressed + 10, dirty);
  assert.deepEqual(await b.take(compressed + 3, dirty.length), dirty);
  root.send(8);
  await Promise.all([a.take(9), b.take(9)]);
  a.send(12); b.send(12);
  assert.deepEqual(await root.take(compressed + 11, dirty.length), dirty);
  for (const e of participant) e.send(13);
  await Promise.all(participant.map(e => e.take(13)));
  for (const e of participant) e.peer.end();
  await routing;
});
test("the directory reassembles split headers and pages and consumes the following frame", async t => {
  const [root, a, b] = Array.from({ length: 3 }, () => endpoint());
  root.router.remoteFamily = "IPv4";
  const stream = root.router[Symbol.asyncIterator]();
  root.router[Symbol.asyncIterator] = async function* () {
    for await (const chunk of stream) {
      // Cross both the 8-byte header and the 4-byte compressed-length field.
      for (let offset = 0; offset < chunk.length; offset += 7) yield chunk.subarray(offset, offset + 7);
    }
  };
  const routing = routePages(root.router, [a.router, b.router], t.signal);
  await handshake(root, a, b);
  const first = Buffer.alloc(65536, 42), second = Buffer.from([0, 0, 0, 3, 7, 11, 13]);
  for (const page of [0, 1]) { a.send(1, undefined, page); await root.take(1, 0, page); }
  const frames = Buffer.alloc(16 + first.length + second.length);
  frames.writeUInt32BE(3);
  first.copy(frames, 8);
  frames.writeUInt32BE(0x80000003, 8 + first.length);
  frames.writeUInt32BE(1, 12 + first.length);
  second.copy(frames, 16 + first.length);
  root.peer.write(frames);
  assert.deepEqual(await a.take(3, first.length), first);
  assert.deepEqual(await a.take(0x80000003, second.length, 1), second);
  for (const e of [root, a, b]) e.send(13);
  await Promise.all([root, a, b].map(e => e.take(13)));
  for (const e of [root, a, b]) e.peer.end();
  await routing;
});

test("a disconnect while filling a fragmented TCP page fails all its participants", async () => {
  const [root, writer, reader] = Array.from({ length: 3 }, () => endpoint());
  root.router.remoteFamily = "IPv6";
  const routing = routePages(root.router, [writer.router, reader.router]);
  await handshake(root, writer, reader);
  writer.send(2); await root.take(2);
  root.send(4, Buffer.alloc(64));
  root.peer.end();
  await assert.rejects(routing, /participant disconnected/);
  assert.ok([root, writer, reader].every(e => e.router.destroyed));
});

test("a dirty page forwarded to a reader keeps its header while an upstream recall is queued", async () => {
  const [root, writer, reader] = Array.from({ length: 3 }, () => endpoint());
  const participants = [root, writer, reader];
  const routing = routePages(root.router, [writer.router, reader.router]);
  await handshake(root, writer, reader);
  const block = Buffer.from([0, 0, 0, 2, 13, 17]);
  const dirty = Buffer.from([0, 0, 0, 2, 29, 42]);
  const compressed = 0x80000000;
  writer.send(2); await root.take(2);
  root.send(compressed + 4, block); await writer.take(compressed + 4, block.length);
  reader.send(1); await writer.take(7);
  const queued = once(reader.peer, "readable");
  writer.send(compressed + 10, dirty);
  await queued;
  root.send(7);
  assert.deepEqual(await root.take(compressed + 10, dirty.length), dirty);
  assert.deepEqual(await reader.take(compressed + 3, dirty.length), dirty);
  for (const e of participants) e.send(13);
  await Promise.all(participants.map(e => e.take(13)));
  for (const e of participants) e.peer.end();
  await routing;
});

test("an upstream recall takes precedence over a pending resident upgrade", async () => {
  const [root, a, b] = Array.from({ length: 3 }, endpoint);
  const routing = routePages(root.router, [a.router, b.router]);
  await handshake(root, a, b);
  const first = Buffer.alloc(65536, 1), changed = Buffer.alloc(65536, 2);
  a.send(1); await root.take(1); root.send(3, first); await a.take(3, first.length);
  b.send(1); await b.take(3, first.length);
  a.send(2);
  await Promise.all([b.take(9), root.take(2)]);
  // The root already started a write before receiving the upgrade request.
  root.send(9);
  b.send(12);
  await a.take(9); a.send(12);
  await root.take(12);
  root.send(4, changed);
  assert.deepEqual(await a.take(4, changed.length), changed);
  for (const e of [root, a, b]) e.send(13);
  await Promise.all([root, a, b].map(e => e.take(13)));
  for (const e of [root, a, b]) e.peer.end();
  await routing;
});
test("losing a member tears down the other directory connections", async () => {
  const [root, a, b] = Array.from({ length: 3 }, endpoint);
  const routing = routePages(root.router, [a.router, b.router]);
  a.peer.end();
  await assert.rejects(routing, /disconnected/);
  for (const e of [root, a, b]) assert.ok(e.router.destroyed);
});

test("a full member link allows cached reads to continue on a writable link", { timeout: 3000 }, async t => {
  const [root, fast, slow] = Array.from({ length: 3 }, endpoint);
  const routing = routePages(root.router, [fast.router, slow.router], t.signal);
  routing.catch(() => {});
  await handshake(root, fast, slow);
  const block = Buffer.alloc(65536, 42);
  fast.send(1);
  await root.take(1);
  root.send(3, block);
  assert.deepEqual(await fast.take(3, block.length), block);
  const queued = once(slow.peer, "readable");
  slow.send(1);
  await queued;
  assert.ok(slow.router.writableNeedDrain);
  for (let i = 0; i < 4; i++) {
    fast.send(1);
    await fast.take(6);
  }
  assert.deepEqual(await slow.take(3, block.length), block);
  for (const e of [root, fast, slow]) e.send(13);
  await Promise.all([root, fast, slow].map(e => e.take(13)));
  for (const e of [root, fast, slow]) e.peer.end();
  await routing;
});

test("64 KiB ownership requires one exclusive leaf on every coherent subpage", async () => {
  const [root, a, b] = Array.from({ length: 3 }, () => endpoint());
  let sample;
  const routing = routePages(root.router, [a.router, b.router], undefined, fn => { sample = fn; });
  assert.throws(sample, /unavailable/);
  await handshake(root, a, b, 16384n, 147456n);
  const hints = (...want) => assert.deepEqual(sample(), Uint16Array.from(want));
  const bytes = Buffer.alloc(16384);
  for (let page = 0; page < 9; page++) {
    const leaf = page === 7 ? b : a;
    leaf.send(2, undefined, page); await root.take(2, 0, page);
    if (page === 3) hints(0, 0, 0);
    root.send(4, bytes, page); await leaf.take(4, bytes.length, page);
  }
  // Unanimous, split across leaves, and an incomplete last region.
  hints(2, 0, 0);
  b.send(2, undefined, 1); await a.take(8, 0, 1);
  hints(0, 0, 0);
  a.send(11, bytes, 1); await b.take(4, bytes.length, 1);
  hints(0, 0, 0);
  a.send(2, undefined, 7); await b.take(8, 0, 7);
  b.send(11, bytes, 7); await a.take(4, bytes.length, 7);
  hints(0, 2, 0);
  b.send(1, undefined, 6); await a.take(7, 0, 6);
  hints(0, 0, 0);
  a.send(10, bytes, 6); await b.take(3, bytes.length, 6);
  hints(0, 0, 0);
  for (const e of [root, a, b]) e.send(13);
  await Promise.all([root, a, b].map(e => e.take(13)));
  await routing;
  assert.throws(sample, /unavailable/);
});

test("a buffered exclusive grant stays neutral until the frame leaves the directory", async () => {
  const [root, a, b] = Array.from({ length: 3 }, () => endpoint());
  let sample;
  const routing = routePages(root.router, [a.router, b.router], undefined, fn => { sample = fn; });
  await handshake(root, a, b);
  a.send(2); await root.take(2);
  const queued = once(a.peer, "readable");
  root.send(4, Buffer.alloc(65536));
  await queued;
  assert.ok(a.router.writableLength > 0);
  assert.deepEqual(sample(), Uint16Array.of(0, 0));
  await a.take(4, 65536);
  assert.deepEqual(sample(), Uint16Array.of(2, 0));
  for (const e of [root, a, b]) e.send(13);
  await Promise.all([root, a, b].map(e => e.take(13)));
  await routing;
});

test("sampling a memory64-sized directory rejects without allocating a region table", async () => {
  const [root, a, b] = Array.from({ length: 3 }, () => endpoint());
  let sample;
  const routing = routePages(root.router, [a.router, b.router], undefined, fn => { sample = fn; });
  await handshake(root, a, b, 65536n, 2n ** 32n + 65536n);
  assert.throws(sample, /wasm32/);
  for (const e of [root, a, b]) e.send(13);
  await Promise.all([root, a, b].map(e => e.take(13)));
  await routing;
});

test("group peer samples the directory process over IPC and cancels pending reads on close", { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "uk-hint-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const worker = new URL("../federation/fabric/group-worker.mjs", import.meta.url);
  await mkdir(join(dir, "worker"));
  await writeFile(join(dir, "worker/group-worker.js"), `
    if (process.pid === ${process.pid}) throw new Error("Page directory shares the guest process");
    import(${JSON.stringify(worker.href)});
  `);
  const members = [0, 1].map(i => ({ cpus: 1, transport: { kind: "unix", directory: join(dir, String(i)) } }));
  for (const member of members) await mkdir(member.transport.directory, { mode: 0o700 });
  const [peer, ...leaves] = await Promise.all([openGroupPeer(members, { base: pathToFileURL(dir + "/"), signal: t.signal }),
    ...members.map(m => openPeer("secondary", m.transport, { signal: t.signal }))]);
  t.after(() => Promise.all(leaves.map(l => l.close())));
  let closing;
  t.after(() => closing ?? peer.close(new Error("Test finished")).catch(() => {}));
  const links = [peer, ...leaves];
  const lines = links.map(link => createInterface({ input: link.control })[Symbol.asyncIterator]());
  const send = (i, msg) => links[i].control.write(JSON.stringify(msg) + "\n");
  const take = async (i, type) => assert.equal(JSON.parse((await lines[i].next()).value).type, type);
  for (const i of [1, 2]) send(i, { type: "ready", host: String(i), cores: 1, cpuRanges: 1, digest: "kernel" });
  await take(0, "ready");
  await assert.rejects(peer.regionOwners(), /unavailable/);
  send(0, { type: "clock" });
  for (const i of [1, 2]) { await take(i, "clock"); send(i, { type: "clock", time: Date.now() }); }
  await take(0, "clock");
  const [root, a, b] = links.map(l => endpoint([l.paging]));
  await handshake(root, a, b);
  b.send(2); await root.take(2);
  root.send(4, Buffer.alloc(65536)); await b.take(4, 65536);
  const seen = await peer.regionOwners();
  assert.deepEqual(seen, Uint16Array.of(3, 0));
  seen.fill(1);
  assert.deepEqual(await peer.regionOwners(), Uint16Array.of(3, 0));
  const reading = peer.regionOwners();
  closing = peer.close(new Error("test stop")).catch(() => {});
  await assert.rejects(reading, /test stop/);
  await assert.rejects(peer.regionOwners(), /test stop/);
  await closing;
});

test("an aborted group releases every stream while waiting for the member hellos", { timeout: 3000 }, async t => {
  const { joinGroup } = await import("../federation/fabric/group.mjs");
  const dir = await mkdtemp(join(tmpdir(), "uk-group-abort-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const controller = new AbortController();
  const transports = [0, 1, 2].map(n => ({ kind: "unix", directory: join(dir, String(n)) }));
  await Promise.all(transports.map(({ directory }) => mkdir(directory, { mode: 0o700 })));
  const done = joinGroup({ transport: transports[0],
    members: transports.slice(1).map(transport => ({ transport, cpus: 1 })) }, controller.signal);
  const endpoints = await Promise.all(transports.map((transport, i) =>
    openPeer(i ? "secondary" : "primary", transport, { signal: t.signal })));
  t.after(() => Promise.all(endpoints.map(peer => peer.close())));
  const closed = endpoints.flatMap(peer => [peer.control, peer.paging]).map(socket => {
    socket.resume();
    return once(socket, "close");
  });
  const reason = new Error("provider disconnected during admission");
  controller.abort(reason);
  await assert.rejects(done, error => error === reason);
  await Promise.all(closed);
});

test("group shutdown rolls back a prepared leaf before forwarding stop to active members", { timeout: 2000 }, async t => {
  const rootPage = endpoint(), oldPage = endpoint(), latePage = endpoint();
  const [hostStream, rootControl] = duplexPair(), [oldStream, oldControl] = duplexPair(), [lateStream, lateControl] = duplexPair();
  const transport = (control, paging) => ({ kind: "sockets", control, paging });
  function control(stream) {
    const lines = createInterface({ input: stream })[Symbol.asyncIterator]();
    return { send: value => stream.write(JSON.stringify(value) + "\n"), async take(type) {
      const value = JSON.parse((await lines.next()).value);
      assert.equal(value.type, type);
      return value;
    } };
  }
  const host = control(hostStream), old = control(oldStream), late = control(lateStream);
  const controller = new AbortController(), ready = Promise.withResolvers();
  const done = joinGroup({ transport: transport(rootControl, rootPage.router),
    members: [{ cpus: 1, transport: transport(oldControl, oldPage.router) }],
    reserve: [{ slot: "spare", cpus: 1 }], onAdmission: ready.resolve }, controller.signal);
  done.catch(() => {});
  t.after(async () => {
    controller.abort();
    await done.catch(() => {});
    for (const stream of [hostStream, oldStream, lateStream, rootPage.peer, oldPage.peer, latePage.peer]) stream.destroy();
  });
  const fields = { type: "ready", host: "old", cores: 1, maxMemoryMiB: 64, cpuRanges: 1,
    lateAdmission: 1, digest: "kernel", policy: {} };
  old.send(fields); await host.take("ready");
  host.send({ type: "clock" }); await old.take("clock"); old.send({ type: "clock", time: Date.now() }); await host.take("clock");
  host.send({ type: "start", cpu: 1, cpus: 3, primaryCpus: 1, memoryMiB: 64, epochMs: Date.now(), irqWordSlot: 108 });
  await old.take("start");
  function greet(page, root = false) {
    const bytes = Buffer.alloc(24);
    bytes.writeBigUInt64BE(65536n); bytes.writeBigUInt64BE(64n * 1048576n, 8); bytes.writeBigUInt64BE(BigInt(root), 16);
    page.send(hello, bytes);
  }
  greet(rootPage, true); greet(oldPage);
  await Promise.all([rootPage, oldPage].map(page => page.take(hello, 24)));
  const admission = await ready.promise;
  const joining = admission.addLeaf({ slot: "spare", admissionId: 37, transport: transport(lateControl, latePage.router) });
  late.send({ ...fields, host: "late" });
  await late.take("clock"); late.send({ type: "clock", time: Date.now() }); await late.take("prepare-member");
  greet(latePage); late.send({ type: "member-prepared" });
  await joining;
  host.send({ type: "stop" }); await old.take("stop");
  assert.equal(lateControl.destroyed, true, "the unstarted control stream must be released");
  assert.equal(latePage.router.destroyed, true, "the unstarted pager must be released");
  for (const page of [rootPage, oldPage]) page.send(13);
  await Promise.all([rootPage, oldPage].map(page => page.take(13)));
  oldStream.end(); hostStream.end();
  assert.deepEqual((await done).members.map(member => member.host), ["old"]);
});

test("the directory releases its private socket path when its owner process disconnects", { timeout: 5000 }, async t => {
  const { fork } = await import("node:child_process");
  const { stat } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "uk-owner-exit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const directory = join(dir, "upstream");
  await mkdir(directory, { mode: 0o700 });
  const members = [1, 2].map(i => ({ cpus: 1, transport: { kind: "unix", directory: join(dir, String(i)) } }));
  for (const member of members) await mkdir(member.transport.directory, { mode: 0o700 });
  const worker = fork(new URL("../federation/fabric/group-worker.mjs", import.meta.url), [], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(worker, "exit");
  t.after(async () => { worker.kill(); await exited; });
  worker.send({ type: "start", options: { members, directory } });
  const [up, ...leaves] = await Promise.all([openPeer("primary", { kind: "unix", directory }, { signal: t.signal }),
    ...members.map(m => openPeer("secondary", m.transport, { signal: t.signal }))]);
  t.after(() => Promise.all([up, ...leaves].map(peer => peer.close())));
  worker.disconnect();
  assert.deepEqual(await exited, [0, null]);
  await assert.rejects(stat(directory), { code: "ENOENT" });
  for (const member of members) assert.ok((await stat(member.transport.directory)).isDirectory());
});

test("a running directory admits a cold leaf in its reserved range without losing a dirty page or a pending census", { timeout: 8000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "uk-late-leaf-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "worker"));
  const worker = new URL("../federation/fabric/group-worker.mjs", import.meta.url);
  await writeFile(join(dir, "worker/group-worker.js"), 'import(' + JSON.stringify(worker.href) + ')');
  async function transport(id) {
    const directory = join(dir, id);
    await mkdir(directory, { mode: 0o700 });
    return { kind: "unix", directory };
  }
  const initial = await transport("initial");
  const reserve = [{ slot: "b", cpus: 2 }, { slot: "c", cpus: 1 }];
  const [group, leaf] = await Promise.all([
    openGroupPeer([{ cpus: 1, transport: initial }], { base: pathToFileURL(dir + "/"), signal: t.signal, reserve }),
    openPeer("secondary", initial, { signal: t.signal }),
  ]);
  let finished;
  t.after(() => finished ?? group.close(new Error("test finished")).catch(() => {}));
  t.after(() => leaf.close());
  function control(sock) {
    const it = createInterface({ input: sock })[Symbol.asyncIterator]();
    return { send: m => sock.write(JSON.stringify(m) + "\n"),
      async take(type) { const m = JSON.parse((await it.next()).value); assert.equal(m.type, type); return m; } };
  }
  const host = control(group.control), old = control(leaf.control), rootPage = endpoint([group.paging]), oldPage = endpoint([leaf.paging]);
  const helloFields = { type: "ready", pageModel: 1, modelFormat: 3, host: "old", cores: 4, maxMemoryMiB: 64, cpuRanges: 1, lateAdmission: 1, digest: "kernel", policy: {} };
  old.send(helloFields);
  const roster = await host.take("ready");
  assert.deepEqual(roster.reserved.map(r => [r.slot, r.member, r.first, r.count]), [["b", 2, 1, 2], ["c", 3, 3, 1]]);
  host.send({ type: "clock" }); await old.take("clock"); old.send({ type: "clock", time: Date.now() }); await host.take("clock");
  const start = { type: "start", cpu: 1, cpus: 5, primaryCpus: 1, memoryMiB: 64, epochMs: Date.now(), irqWordSlot: 108, consoleBytes: 32 };
  const modelSlots = [...roster.members, ...roster.reserved];
  const oldSeed = Buffer.alloc(36, 14), lateSeed = Buffer.alloc(36, 35);
  host.send({ ...start, pageModel: 1, modelSeed: packMemberModels([oldSeed, null, lateSeed], modelSlots).toString("base64") });
  assert.equal((await old.take("start")).modelSeed, oldSeed.toString("base64"));
  function greet(pager, root = false, unit = 65536) {
    const layout = Buffer.alloc(24);
    layout.writeBigUInt64BE(BigInt(unit)); layout.writeBigUInt64BE(64n * 1048576n, 8); layout.writeBigUInt64BE(BigInt(root), 16);
    pager.send(hello, layout);
  }
  greet(rootPage, true); greet(oldPage); await Promise.all([rootPage, oldPage].map(e => e.take(hello, 24)));
  oldPage.send(2); await rootPage.take(2);
  rootPage.send(4, Buffer.alloc(65536, 17)); await oldPage.take(4, 65536);

  async function startJoin(name, slot, signal) {
    const link = await transport(name);
    const opening = group.addLeaf({ slot, transport: link, signal });
    opening.catch(() => {});
    const remote = await openPeer("secondary", link, { signal: t.signal });
    t.after(() => remote.close());
    return { opening, ctl: control(remote.control), page: endpoint([remote.paging]), remote };
  }
  async function prepare(candidate, name) {
    candidate.ctl.send({ ...helloFields, host: name });
    await candidate.ctl.take("clock"); candidate.ctl.send({ type: "clock", time: Date.now() });
    return candidate.ctl.take("prepare-member");
  }
  const badKernel = await startJoin("wrong-kernel", "b");
  badKernel.ctl.send({ ...helloFields, digest: "different" });
  await assert.rejects(badKernel.opening, /incompatible/i);
  const badPage = await startJoin("wrong-geometry", "b");
  await prepare(badPage, "wrong");
  greet(badPage.page, false, 4096); badPage.ctl.send({ type: "member-prepared" });
  await assert.rejects(badPage.opening, /geometry/);

  const cancel = new AbortController();
  const stalled = await startJoin("cancelled", "b", cancel.signal);
  await prepare(stalled, "cancelled");
  const duplicate = await transport("duplicate");
  await assert.rejects(group.addLeaf({ slot: "b", transport: duplicate }), /occupied|opening/);
  cancel.abort();
  await assert.rejects(stalled.opening);

  const rolledBack = await startJoin("rollback", "b");
  await prepare(rolledBack, "rollback");
  greet(rolledBack.page); rolledBack.ctl.send({ type: "member-prepared" });
  assert.deepEqual((await rolledBack.opening).cpus, [2, 3]);
  await group.abortLeaf("b");

  host.send({ type: "stats-request", id: 7 }); await old.take("stats-request");
  host.send({ type: "page-model-request" }); await old.take("page-model-request");
  rootPage.send(8); await oldPage.take(8); // outstanding recall belongs to the original writer
  const live = await startJoin("live", "c");
  const late = await prepare(live, "late");
  assert.deepEqual([late.cpu, late.cpus, late.memberFirst, late.memberCount, late.irqWordSlot], [4, 5, 4, 1, 120]);
  assert.equal(late.modelSeed, lateSeed.toString("base64"));
  greet(live.page); live.ctl.send({ type: "member-prepared" });
  const admitted = await live.opening;
  assert.deepEqual([admitted.member, admitted.identity, admitted.cpus, admitted.link], [3, "late", [4, 4], "unix"]);
  host.send({ ...start, cpu: 4 });
  assert.equal((await live.ctl.take("start")).memberFirst, 4);
  await live.page.take(hello, 24);
  await assert.rejects(group.abortLeaf("c"), /running/);
  old.send({ type: "stats", id: 7, stats: { tick: 1 } });
  assert.deepEqual((await host.take("stats")).stats.members.map(m => m.host), ["old"]);
  old.send({ type: "page-model", weights: oldSeed.toString("base64") });
  const checkpoint = async () => unpackMemberModels(Buffer.from((await host.take("page-model")).weights, "base64"), modelSlots);
  assert.deepEqual(await checkpoint(), [oldSeed, null, null]);
  host.send({ type: "page-model-request" });
  for (const [c, model] of [[old, oldSeed], [live.ctl, lateSeed]]) {
    await c.take("page-model-request");
    c.send({ type: "page-model", weights: model.toString("base64") });
  }
  assert.deepEqual(await checkpoint(), [oldSeed, null, lateSeed]);
  live.page.send(2); const dirty = Buffer.alloc(65536, 91);
  oldPage.send(11, dirty);
  assert.deepEqual(await rootPage.take(11, 65536), dirty);
  await rootPage.take(2);
  rootPage.send(4, dirty);
  assert.deepEqual(await live.page.take(4, 65536), dirty);
  assert.equal((await group.regionOwners())[0], 4);
  host.send({ type: "stats-request", id: 8 });
  for (const c of [old, live.ctl]) { await c.take("stats-request"); c.send({ type: "stats", id: 8, stats: {} }); }
  assert.deepEqual((await host.take("stats")).stats.members.map(m => [m.member, m.host]), [[1, "old"], [3, "late"]]);
  host.send({ type: "stop" });
  await Promise.all([old, live.ctl].map(c => c.take("stop")));
  for (const p of [rootPage, oldPage, live.page]) p.send(13);
  await Promise.all([rootPage, oldPage, live.page].map(p => p.take(13)));
  leaf.control.end(); live.remote.control.end(); group.control.end();
  finished = group.close();
  assert.deepEqual((await finished).members.map(m => m.host), ["old", "late"]);
});

test("a committed leaf disconnect fails the directory even with an outstanding request on its page", async () => {
  const [root, a, b, late] = Array.from({ length: 4 }, () => endpoint());
  let prepare;
  const routing = routePages(root.router, [a.router, b.router], undefined, undefined, fn => { prepare = fn; });
  await handshake(root, a, b);
  const layout = Buffer.alloc(24);
  layout.writeBigUInt64BE(65536n); layout.writeBigUInt64BE(131072n, 8);
  const prepared = prepare(late.router, 3);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(hello);
  for (const byte of Buffer.concat([header, layout])) {
    const arrived = once(late.router, "readable");
    late.peer.write(Buffer.of(byte));
    await arrived;
  }
  const commit = await prepared;
  commit();
  await late.take(hello, 24);
  late.send(2); await root.take(2);
  root.send(4, Buffer.alloc(65536, 27)); await late.take(4, 65536);
  a.send(1); await late.take(7);
  late.peer.end();
  await assert.rejects(routing, /participant disconnected/);
  for (const endpoint of [root, a, b, late]) {
    assert.ok(endpoint.router.destroyed);
    endpoint.peer.destroy();
  }
});
