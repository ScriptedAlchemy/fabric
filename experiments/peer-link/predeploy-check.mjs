import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, open, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { mock } from "node:test";
import { setImmediate } from "node:timers/promises";
import { requestFileGrant } from "@fabric/client/file-grants";
import { openPeerMount } from "@fabric/client/peer-mount";
import { parseExportName, parseJobId } from "@fabric/contract";
import { peerOperation as op } from "@fabric/contract/peer";
import { PeerSessions } from "@fabric/peer";
import { peerTimingBytes } from "@fabric/peer/native";
import { createFileExports } from "@fabric/provider/file-exports";
import { fabricHome, providerIdentity } from "@fabric/provider/provider-identity";
import { engine, mib, requirePageSize, resources } from "./common.mjs";

const [local, device, directory, action, amount = "200"] = process.argv.slice(2);
assert.ok(local && device && directory && action && process.env.FABRIC_HOME);
const count = Number(amount);
assert.ok(Number.isSafeInteger(count) && count > 0);
requirePageSize();
const startResource = await resources(directory);
const key = await providerIdentity();
const addon = engine();
const flag = { read: true, write: false, truncate: false, append: false };
const empty = Buffer.alloc(0);
const proof = Buffer.alloc(mib, 0x53);
const signal = new AbortController().signal;
const input = createInterface({ input: process.stdin });
const messages = input[Symbol.asyncIterator]();
const emit = object => console.log(JSON.stringify(object));
const command = async () => JSON.parse((await messages.next()).value);
const eventually = async check => {
  while (!check()) await setImmediate();
};

const root = join(directory, "tree");
await mkdir(root, { recursive: true });
if (action !== "kill") {
  await writeFile(join(root, "source"), Buffer.concat([proof, proof]));
  if (action === "correct") {
    for (let i = 0; i < 10; i++) {
      const dir = join(root, String(i));
      await mkdir(dir, { recursive: true });
      for (let j = 0; j < 500; j += 32) {
        await Promise.all(Array.from({ length: Math.min(32, 500 - j) }, (_, n) =>
          writeFile(join(dir, String(j + n)), "proof")));
      }
    }
  }
}
let peer, manager, origin;
const members = () => new Set([key.id, peer.id]);
const files = createFileExports({ exporter: key.id, origin: () => origin, liveMembers: members });

const server = createServer({ ...key, minVersion: "TLSv1.3", requestCert: true, rejectUnauthorized: false },
  async (req, res) => {
    if (!await files.route(req, res, req.url)) res.writeHead(404).end();
  });
server.on("upgrade", (req, socket, head) => {
  if (manager) void manager.accept(req, socket, head);
  else socket.destroy();
});
server.listen(0, local);
await once(server, "listening");
origin = `https://${local}:${server.address().port}`;
const advertisement = { id: key.id, url: origin, links: [{ url: origin, prefix: 30, mbps: 100_000, roce: device }] };
emit(advertisement);
peer = await command();
const remote = new URL(peer.url).hostname;
assert.ok(remote !== local);
const reportClosed = closed => {
  const { descriptors, busySlots, reservedBytes, mounts, lateAdmissions } = closed;
  assert.deepEqual([descriptors, busySlots, reservedBytes, mounts, lateAdmissions], [0, 0, 0, 0, 0]);
  return { descriptors, busySlots, reservedBytes, mounts, lateAdmissions };
};
let lastGated;
let incoming = 0;
let outbound = Promise.withResolvers();
async function control(session, { stream }, body) {
  const lane = session.native;
  const request = JSON.parse(body);
  if (request === "hello") return { body };
  if (request === "stats") return { body: Buffer.from(JSON.stringify(lane.stats())) };
  if (request === "race" || request === "gated") {
    const gated = request === "gated";
    const path = join(directory, gated ? "blocked" : "race");
    await writeFile(path, proof);
    const file = await open(path, gated ? "r" : "r+");
    try {
      const id = lane.register(1, stream, file.fd, !gated, addon.now() + 25_000_000_000n, gated);
      if (gated) lastGated = { id, fallbacks: lane.stats().fallbacks, lane };
      return { body: Buffer.from(JSON.stringify(id)) };
    } finally { await file.close(); }
  }
  assert.ok(["expire", "drop", "kill"].includes(request));
  await eventually(() => lane.stats().fallbacks > lastGated.fallbacks);
  if (request === "drop") {
    lane.stop();
  } else if (request === "kill") {
    const event = { pid: process.pid, signal: "SIGKILL", fallbacks: lane.stats().fallbacks, load: (await resources(directory)).load };
    await new Promise(resolve => process.stdout.write(JSON.stringify(event) + "\n", resolve));
    process.kill(process.pid, "SIGKILL");
  } else {
    assert.equal(lane.renew(lastGated.id, addon.now()), true);
  }
  return { body: empty };
}

function sessions(bidirectional = true) {
  return new PeerSessions({
    key, localLinks: [{ address: local, prefix: 30, mbps: 100_000, roce: device }],
    native: addon, ...(bidirectional && { provider: key.id }),
    async admit(id) {
      if (id !== peer.id) return false;
      if (action === "cross") {
        incoming++;
        await outbound.promise;
      }
      return true;
    },
    handle: (session, frame, body, signal) => frame.operation === op.echo
      ? control(session, frame, body) : files.handlePeer(session, frame, body, signal),
  });
}

async function connect() {
  const session = await manager.connect(peer, signal);
  assert.ok(session.native, "Expected RoCEv2");
  assert.deepEqual(session.link, { sender: local, receiver: remote });
  return session;
}

async function call(session, stream, message) {
  const body = await session.frames.exchange({ operation: op.echo, stream, body: Buffer.from(JSON.stringify(message)) }, signal);
  return body.length ? JSON.parse(body) : undefined;
}

async function mount(name) {
  const exportName = parseExportName(name);
  const job = parseJobId(randomUUID());
  assert.ok(exportName.ok && job.ok);
  const expected = { export: exportName.value, job: job.value, mode: "rw" };
  const grant = await requestFileGrant(peer, key, { ...expected, audience: key.id }, signal);
  return openPeerMount(manager, peer, grant, expected, signal);
}

async function correctness(session, count) {
  const fs = await mount("proof");
  try {
    for (const size of [4096, mib]) {
      const files = await Promise.all(Array.from({ length: 4 }, (_, n) => fs.create(`/written-${size}-${n}`, 0o600)));
      for (let round = 0; round < count; round++) {
        const block = Buffer.alloc(size, round % 251);
        const written = await Promise.all(files.map(file => file.write(0, block)));
        assert.deepEqual(written, Array(4).fill(size));
        for (const bytes of await Promise.all(files.map(file => file.read(0, size)))) assert.deepEqual(bytes, block);
      }
      await Promise.all(files.map(file => file.close()));
    }
    const tree = (await fs.readdir("/")).filter(entry => /^[0-9]$/.test(entry.name));
    assert.equal(tree.length, 10);
    let visited = 0;
    for (const { name } of tree) {
      const path = "/" + name;
      for (const entry of await fs.readdir(path)) {
        const file = await fs.open(path + "/" + entry.name, flag);
        assert.equal(Buffer.from(await file.read(0, 5)).toString(), "proof");
        await file.close();
        visited++;
      }
    }
    assert.equal(visited, 5000);
    const stream = session.frames.newStream();
    const lane = session.native;
    const timing = Buffer.alloc(peerTimingBytes);
    const run = async (operation, scope, handle, size = 0, offset = 0n) => {
      const out = Buffer.alloc(size);
      const length = await lane.invoke(operation, scope, handle, offset, size, 0, out, timing);
      return out.subarray(0, length);
    };
    for (let i = 0; i < count; i++) {
      const id = await call(session, stream, "race");
      const [before] = await Promise.all([
        run(op.read, stream, id, 4096), run(op.truncate, stream, id, 0, 1000n),
      ]);
      assert.deepEqual(before, proof.subarray(0, 4096));
      const [short] = await Promise.all([run(op.read, stream, id, 4096), run(op.close, stream, id)]);
      assert.deepEqual(short, proof.subarray(0, 1000));
      await assert.rejects(run(op.read, stream, id, 4096), { errno: 9 });
      const scope = session.frames.newStream();
      const blocked = await call(session, scope, "gated");
      const rejected = assert.rejects(run(op.read, scope, blocked, mib), { errno: 110 });
      await Promise.all([rejected, call(session, scope, "expire")]);
    }
    assert.equal(fs.transfer("/").protocol, "rdma");
    return { depth: 4, roundsPerSize: count, treeFiles: visited, truncate: count, close: count, expiryDuringRead: count };
  } finally { await fs.close(); }
}

async function stress(seconds) {
  const from = performance.now();
  const expires = from + seconds * 1000;
  const totals = { mounts: 0, expired: 0, renewed: 0, opens: 0, reads: 0 };
  await Promise.all(Array.from({ length: 12 }, async (_, index) => {
    while (performance.now() < expires) {
      const fs = await mount(index < 4 ? "short" : "proof");
      totals.mounts++;
      const firstViewEnded = performance.now() + 1000;
      let renewed = false;
      try {
        for (let i = 0; i < 20 || index < 4; i++) {
          const file = await fs.open("/source", flag);
          totals.opens++;
          try {
            assert.deepEqual(await file.read(4096, 4096), proof.subarray(0, 4096));
            totals.reads++;
            if (!renewed && performance.now() >= firstViewEnded) {
              totals.renewed++;
              renewed = true;
            }
          } finally { await file.close(); }
        }
      } catch (error) {
        if (!["EACCES", "ETIMEDOUT", "EBADF"].includes(error.code)) throw error;
        totals.expired++;
      } finally { await fs.close(); }
    }
  }));
  assert.ok(totals.expired > 0 && totals.renewed > 0);
  return { ...totals, elapsedSeconds: (performance.now() - from) / 1000 };
}

async function interruptRead(session, interruption) {
  const stream = session.frames.newStream();
  const id = await call(session, stream, "gated");
  const read = session.native.invoke(op.read, stream, id, 0n, mib, 0, undefined, Buffer.alloc(peerTimingBytes));
  const denied = assert.rejects(read, { errno: 107 });
  await Promise.all([denied, call(session, stream, interruption).catch(() => {})]);
  return reportClosed(await session.native.closed);
}

try {
  if (action === "cross") {
    mock.timers.enable({ apis: ["setTimeout"] });
    for (let i = 0; i < count; i++) {
      const { startingAt } = await command();
      outbound = Promise.withResolvers();
      manager = sessions();
      await eventually(() => Date.now() >= startingAt);
      const opening = connect();
      // The incoming admission must see a local dial before it can elect the initiator.
      await setImmediate();
      outbound.resolve();
      const session = await opening;
      const retained = session.frames.retain();
      assert.equal(await call(session, session.frames.newStream(), "hello"), "hello");
      assert.equal(manager.stats().length, 1);
      mock.timers.tick(30_000);
      assert.equal(session.frames.signal.aborted, false);
      emit({ crossed: i + 1 });
      await command();
      retained();
      mock.timers.tick(30_000);
      const closed = reportClosed(await session.native.closed);
      assert.deepEqual(manager.stats(), []);
      emit({ idle: i + 1, closed });
      manager.close();
    }
    assert.ok(incoming >= count, String(incoming));
    emit({ incoming, total: count });
  } else if (action === "drop") {
    manager = sessions(false);
    emit({ configured: true });
    for (let i = 0; i < count; i++) {
      const { direction } = await command();
      if (direction === "exporter") {
        await command();
        emit({ closed: reportClosed(await lastGated.lane.closed) });
      } else {
        const session = await connect();
        emit({ interrupted: 1, closed: await interruptRead(session, "drop") });
      }
    }
  } else {
    manager = sessions(action !== "kill");
    if (action !== "kill") {
      await files.publish({ name: "proof", directory: root, mode: "rw", ttlMs: 60_000, allow: "enrolled" });
      await files.publish({ name: "short", directory: root, mode: "rw", ttlMs: 1450, allow: "enrolled" });
    }
    emit({ configured: true });
    const { direction } = await command();
    if (action === "kill" && direction === "exporter") {
      await messages.next();
    } else {
      const session = await connect();
      const retain = session.frames.retain();
      let result;
      if (action === "correct") result = await correctness(session, count);
      else if (action === "stress") result = await stress(count);
      else if (action === "idle") {
        assert.equal(await call(session, session.frames.newStream(), "hello"), "hello");
        const start = performance.now();
        retain();
        await session.native.closed;
        result = { idleSeconds: (performance.now() - start) / 1000 };
      } else if (action === "kill") {
        result = { interrupted: 1, closed: await interruptRead(session, "kill") };
      } else throw new Error("Unknown check");
      emit({ result, before: startResource, after: await resources(directory), native: session.native.stats() });
      await command();
      retain();
      session.frames.close();
      emit({ closed: reportClosed(await session.native.closed) });
    }
  }
} finally {
  input.close();
  process.stdin.pause();
  manager?.close();
  // End the peer before releasing native mounts or TLS listeners.
  await files.close();
  await server[Symbol.asyncDispose]();
}
