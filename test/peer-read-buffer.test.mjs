import "./private-home.mjs";
import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import test from "node:test";
import { once } from "node:events";
import { peerOperation } from "@fabric/contract/peer";
import { openPeerMount } from "@fabric/client/peer-mount";
import { serveNativeMount } from "@fabric/guest/native-mount";

const u16 = value => { const bytes = Buffer.alloc(2); bytes.writeUInt16LE(value); return bytes; };
const u32 = value => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; };
const u64 = value => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(BigInt(value)); return bytes; };
const text = value => Buffer.concat([u16(Buffer.byteLength(value)), Buffer.from(value)]);
function message(type, tag, ...fields) {
  const body = Buffer.concat(fields);
  return Buffer.concat([u32(7 + body.length), Buffer.of(type), u16(tag), body]);
}

function nineP2000Client(socket) {
  const replies = [];
  const waiters = [];
  socket.onReply = chunk => {
    replies.push(Buffer.from(chunk));
    waiters.shift()?.();
  };
  async function call(frame) {
    socket.push(frame);
    while (!replies.length) await new Promise(resolve => waiters.push(resolve));
    const reply = replies.shift();
    assert.ok(reply);
    if (reply[4] === 7) throw new Error(`9P error ${reply.readUInt32LE(7)}`);
    return reply;
  }
  return {
    async version(msize) {
      const reply = await call(message(100, 0xffff, u32(msize), text("9P2000.L")));
      return reply.readUInt32LE(7);
    },
    async mount() {
      await call(message(104, 1, u32(0), u32(0xffffffff), text("root"), text("fs1"), u32(0)));
      await call(message(110, 2, u32(0), u32(1), u16(1), text("data")));
      await call(message(12, 3, u32(1), u32(0)));
    },
    async read(offset, count) {
      const reply = await call(message(116, 4, u32(1), u64(offset), u32(count)));
      const length = reply.readUInt32LE(7);
      return reply.subarray(11, 11 + length);
    },
  };
}

function peerFixture(t, readResult) {
  const calls = [];
  const native = {
    invoke(op, stream, handle, offset, length, spin, output, timings) {
      calls.push({ op, stream, handle, offset: Number(offset), length, owned: output === undefined, timings });
      const bytes = readResult(length, Number(offset));
      if (output === undefined) return bytes;
      bytes.copy(output, 0, 0, Math.min(bytes.length, output.length));
      return Math.min(bytes.length, output.length);
    },
    stats: () => ({}),
  };
  const frames = {
    signal: new AbortController().signal,
    newStream: () => 7,
    retain: () => () => {},
    exchange: async call => {
      if (call.operation === peerOperation.mount) return Buffer.from(JSON.stringify({ result: null }));
      if (call.operation === peerOperation.unmount) return Buffer.from(JSON.stringify({ result: null }));
      if (call.operation === peerOperation.path) {
        return Buffer.from(JSON.stringify({ result: {
          handle: "1", writable: true,
          attr: { type: "file", mode: 0o644, uid: 0, gid: 0, size: "4096", dev: "0", ino: "1", nlink: "1",
            atimeMs: "0", mtimeMs: "0", ctimeMs: "0", version: 1 },
        } }));
      }
      throw new Error(`unexpected exchange ${call.operation}`);
    },
  };
  const attr = {
    type: "file", mode: 0o644, uid: 0, gid: 0, size: "4096", dev: "0", ino: "1", nlink: "1",
    atimeMs: "0", mtimeMs: "0", ctimeMs: "0",
  };
  const rootAttr = { ...attr, type: "dir", mode: 0o755, ino: "0" };
  const filesystem = async (_stream, command) => {
    const code = command[0];
    let result;
    if (code === 1) result = rootAttr;
    else if (code === 6) result = [attr];
    else if (code === 3) result = { handle: "1", writable: true, attr };
    else if (code === 5) result = [];
    else throw new Error(`unexpected path command ${code}`);
    return Buffer.from(JSON.stringify({ result }));
  };
  const session = { peer: "SHA256:".padEnd(71, "a"), frames, filesystem, native, link: {}, closed: Promise.resolve() };
  const sessions = { connect: async () => session };
  const grant = {
    export: "fixtures", mode: "ro", job: "job-one", exporter: session.peer,
    url: "https://127.0.0.1:1", token: "token".repeat(8), expiresAt: Date.now() + 60_000,
  };
  t.after(() => fs.close().catch(() => {}));
  let fs;
  return {
    calls,
    async open() {
      fs = await openPeerMount(sessions, { id: session.peer, url: grant.url }, grant,
        { export: grant.export, mode: grant.mode, job: grant.job }, AbortSignal.timeout(30_000));
      return fs;
    },
  };
}

function guestSocket() {
  const waiters = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      socket.onReply?.(chunk);
      waiters.shift()?.();
      callback();
    },
  });
  socket.waitForWrite = () => new Promise(resolve => waiters.push(resolve));
  return socket;
}

test("the real 9P-to-peer path owns buffers at both negotiated sizes and ordinary reads", async t => {
  const fixture = peerFixture(t, length => Buffer.alloc(length, 0x61 + (length % 20)));
  const fs = await fixture.open();

  for (const msize of [1 << 20, 65_535]) {
    const socket = guestSocket();
    const closeMount = serveNativeMount(socket, fs, true);
    t.after(() => closeMount().catch(() => {}));
    const client = nineP2000Client(socket);
    assert.equal(await client.version(msize), msize);
    await client.mount();
    const count = msize - 7 - 4;
    const data = await client.read(0, count);
    assert.equal(data.length, count);
    assert.equal(fixture.calls.at(-1).length, count);
    assert.equal(fixture.calls.at(-1).owned, true, `msize ${msize} uses the owned path`);
    assert.equal(data[0], 0x61 + (count % 20));
  }

  const socket = guestSocket();
  const closeMount = serveNativeMount(socket, fs, true);
  t.after(() => closeMount().catch(() => {}));
  const client = nineP2000Client(socket);
  await client.version(1 << 20);
  await client.mount();
  const small = await client.read(128, 4096);
  assert.equal(small.length, 4096);
  assert.equal(fixture.calls.at(-1).length, 4096);
  assert.equal(fixture.calls.at(-1).owned, true);
});

test("owned 9P reads expose only short-read bytes and retain subviews", async t => {
  const backing = Buffer.alloc(1 << 20, 0x7a);
  const fixture = peerFixture(t, (length, offset) => offset === 0 && length === 4096 ? backing.subarray(0, 123) : Buffer.alloc(0));
  const fs = await fixture.open();
  const socket = guestSocket();
  const closeMount = serveNativeMount(socket, fs, true);
  t.after(() => closeMount().catch(() => {}));
  const client = nineP2000Client(socket);
  await client.version(1 << 20);
  await client.mount();

  const short = await client.read(0, 4096);
  assert.equal(short.length, 123);
  assert.equal(fixture.calls.at(-1).owned, true);
  assert.deepEqual(short, backing.subarray(0, 123));

  const retained = short.subarray(10, 20);
  assert.equal(retained.buffer, short.buffer);
  assert.deepEqual(retained, Buffer.alloc(10, 0x7a));

  const eof = await client.read(123, 4096);
  assert.equal(eof.length, 0);
});

test("cancelling an owned native read keeps mount cleanup until the call settles", async t => {
  let releaseRead;
  const read = new Promise(resolve => { releaseRead = resolve; });
  const calls = [];
  const native = {
    invoke(...args) {
      calls.push(args);
      return read;
    },
    stats: () => ({}),
    closed: Promise.resolve(),
  };
  const frames = {
    signal: new AbortController().signal,
    newStream: () => 7,
    retain: () => () => {},
    exchange: async call => call.operation === peerOperation.unmount ? Buffer.alloc(0) : Buffer.from(JSON.stringify({ result: null })),
  };
  const attr = { type: "file", mode: 0o644, uid: 0, gid: 0, size: "4096", dev: "0", ino: "1", nlink: "1", atimeMs: "0", mtimeMs: "0", ctimeMs: "0" };
  const filesystem = async (_stream, command) => {
    const result = command[0] === 1 ? { ...attr, type: "dir", ino: "0" }
      : command[0] === 3 ? { handle: "1", writable: false, attr }
      : command[0] === 6 ? [attr] : [];
    return Buffer.from(JSON.stringify({ result }));
  };
  const session = { peer: "SHA256:".padEnd(71, "a"), frames, filesystem, native, link: {}, closed: Promise.resolve() };
  const grant = {
    export: "fixtures", mode: "ro", job: "job-one", exporter: session.peer,
    url: "https://127.0.0.1:1", token: "token".repeat(8), expiresAt: Date.now() + 60_000,
  };
  const controller = new AbortController();
  const fs = await openPeerMount({ connect: async () => session }, { id: session.peer, url: grant.url }, grant,
    { export: grant.export, mode: grant.mode, job: grant.job }, controller.signal);

  const file = await fs.open("/data", { read: true, write: false, truncate: false, append: false });
  const pending = file.read(0, 4096);
  while (!calls.length) await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, { code: "ECANCELED" });

  let closed = false;
  const closing = fs.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false, "close waits for the abandoned native call to settle");
  releaseRead(Buffer.alloc(0));
  await closing;
  assert.equal(closed, true);
});
