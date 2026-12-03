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
