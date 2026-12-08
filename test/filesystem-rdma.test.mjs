import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openFilesystem, openSharedFilesystem } from "@fabric/client/filesystem-client";
import { requestFileGrant } from "@fabric/client/file-grants";
import { filesystemChunkBytes, readLines } from "@fabric/contract";
import { pinnedRequest } from "@fabric/contract/membership-tls";
import { parseRdmaFilesystemRequest, parseRdmaFilesystemResponse, rdmaFilesystemHeader, rdmaFrameBytes } from "@fabric/contract/filesystem-rdma";
import { rootRdmaHelper } from "@fabric/guest/rdma";
import { startRdmaChannel } from "@fabric/guest/rdma-channel";
import { createFileExports } from "@fabric/provider/file-exports";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { mountChannel, openMountChannel } from "../packages/cli/src/mounted-rdma.ts";

const secret = "a".repeat(64);
const writeFlags = { read: true, write: true, truncate: false, append: false };
const interfaces = [{ address: "10.80.0.1", prefix: 30, mbps: 200_000, roce: "mlx5_0" }];

function rdmaFilesystemFrame(metadata, body) {
  return Buffer.concat([rdmaFilesystemHeader(metadata, body.length), body]);
}

test("one pinned RoCEv2 mount channel serves multiple grants and reads current membership for every request", { timeout: 15_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "fabric-mount-rdma-"));
  const [exporter, runner, other] = await Promise.all(["exporter", "runner", "other"].map(name => providerIdentity(join(dir, name))));
  const root = join(dir, "first"), second = join(dir, "second"), helperPath = join(dir, "helper.mjs");
  await Promise.all([mkdir(root), mkdir(second)]);
  await writeFile(join(root, "payload"), Buffer.alloc(128 * 1024, 5));
  await writeFile(join(second, "payload"), "second export");
  // This stand-in carries length-prefixed bytes over a local TCP socket. The native test exercises verbs and tags.
  await writeFile(helperPath, `#!${process.execPath}
import net from 'node:net';
const [,, mode, , , port] = process.argv;
const secret = await new Promise(resolve => process.stdin.once('data', chunk => resolve(chunk.toString().trim())));
if (!/^[a-f0-9]{64}$/.test(secret)) process.exit(1);
const opened = socket => {
  process.stdout.write('OPEN\\n');
  socket.pipe(process.stdout, { end: false });
  process.stdin.pipe(socket);
  socket.on('close', () => process.exit(0));
  socket.on('error', () => process.exit(1));
};
if (mode === 'listen') {
  const server = net.createServer(socket => { server.close(); opened(socket); });
  server.listen(0, '127.0.0.1', () => process.stdout.write('READY ' + server.address().port + '\\n'));
} else {
  const socket = net.connect(Number(port), '127.0.0.1', () => opened(socket));
  socket.on('error', () => process.exit(1));
}
`, { mode: 0o700 });
  let url;
  let channels = true;
  const accepted = new Set([exporter.id, runner.id, other.id]);
  const files = createFileExports({ exporter: exporter.id, origin: () => url, accepted: async () => accepted,
    rdma: () => channels ? { helper: { path: helperPath, interfaces }, floorMiB: 0 } : undefined });
  const server = createServer({ cert: exporter.cert, key: exporter.key, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" },
    async (request, response) => {
      if (!await files.route(request, response, request.url)) response.writeHead(404).end();
    });
  t.after(async () => { await files.close(); await server[Symbol.asyncDispose](); await rm(dir, { recursive: true, force: true }); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `https://127.0.0.1:${server.address().port}`;
  let tlsConnections = 0;
  server.on("secureConnection", () => { tlsConnections++; });
  await files.publish({ name: "first", directory: root, mode: "rw", ttlMs: 60_000, allow: "enrolled" });
  await files.publish({ name: "second", directory: second, mode: "ro", ttlMs: 60_000, allow: "enrolled" });
  const target = { id: exporter.id, url, links: [
    { url: `https://10.80.1.1:${server.address().port}`, mbps: 400_000, prefix: 30, roce: "mlx5_1" },
    { url: `https://10.80.0.1:${server.address().port}`, mbps: 200_000, prefix: 30, roce: "mlx5_0" },
  ] };
  const remote = { path: helperPath, interfaces: [
    { address: "10.80.1.2", mbps: 400_000, prefix: 30, roce: "mlx5_1" },
    { ...interfaces[0], address: "10.80.0.2" },
  ] };
  const job = randomUUID();
  const firstGrant = await requestFileGrant(target, runner, { export: "first", audience: runner.id, mode: "rw", job }, t.signal);
  const secondGrant = await requestFileGrant(target, runner, { export: "second", audience: runner.id, mode: "ro", job }, t.signal);
  channels = false;
  assert.equal(await openMountChannel(target, runner, firstGrant, remote, 0, t.signal), undefined);
  channels = true;
  assert.equal(await openMountChannel(target, other, firstGrant, remote, 0, t.signal), undefined);
  const spoofed = await pinnedRequest(target, new URL("v1/rdma", firstGrant.url).pathname, {
    method: "POST", headers: { authorization: `Bearer ${firstGrant.token}` }, body: '{"sender":"10.90.0.2","receiver":"10.80.0.1"}',
  }, runner);
  assert.equal(spoofed.statusCode, 404);
  spoofed.resume();
  const count = tlsConnections;
  const channel = await openMountChannel(target, runner, firstGrant, remote, 0, t.signal);
  assert.ok(channel);
  assert.deepEqual(channel.link, { sender: "10.80.0.2", receiver: "10.80.0.1" });
  try {
    const mount = grant => openSharedFilesystem(grant, { ...grant, fetch: channel.bind(grant, t.signal), signal: t.signal });
    const first = mount(firstGrant), otherMount = mount(secondGrant);
    const file = await first.open("/payload", writeFlags);
    const bytes = new Uint8Array(filesystemChunkBytes).fill(9);
    const [size, info] = await Promise.all([file.write(0, bytes), otherMount.getattr("/payload")]);
    assert.equal(size, bytes.length);
    assert.equal(Number(info.size), 13);
    assert.deepEqual(await file.read(0, bytes.length), bytes);
    const wrongScope = channel.bind({ ...firstGrant, token: secondGrant.token }, t.signal);
    const refused = await wrongScope(new URL("v1/filesystem", firstGrant.url), { method: "POST", body: '{"op":"getattr","args":["/"]}' });
    assert.equal(refused.status, 401);
    const wrongMode = await channel.bind(secondGrant, t.signal)(new URL("v1/filesystem", secondGrant.url), {
      method: "POST", body: '{"op":"mkdir","args":["/denied",511]}',
    });
    assert.equal(wrongMode.status, 403);
    accepted.delete(runner.id);
    await assert.rejects(first.getattr("/payload"), /revoked member/);
    accepted.add(runner.id);
    await first.close();
    await otherMount.close();
    assert.equal(tlsConnections, count + 2);
    assert.deepEqual(await readFile(join(root, "payload")), Buffer.from(bytes));
  } finally { await channel.close(); }

  const authorization = `Bearer ${firstGrant.token}`;
  const control = await pinnedRequest(target, new URL("v1/rdma", firstGrant.url).pathname, {
    method: "POST", headers: { authorization }, body: '{"sender":"10.80.0.2","receiver":"10.80.0.1"}', signal: t.signal,
  }, runner);
  assert.equal(control.statusCode, 200);
  const lines = readLines(control)[Symbol.asyncIterator]();
  const connect = JSON.parse((await lines.next()).value);
  const raw = startRdmaChannel(helperPath, ["connect", "10.80.0.2", "10.80.0.1", String(connect.ports[0]), "0"], connect.secret, t.signal);
  let lost;
  try {
    await raw.ready();
    const scope = createHash("sha256").update(firstGrant.token).digest("hex");
    await raw.send(rdmaFilesystemFrame({ export: "first", scope },
      Buffer.from(JSON.stringify({ op: "open", args: ["/payload", writeFlags] }))));
    const opened = JSON.parse(parseRdmaFilesystemResponse(await raw.receive()).body).result;
    lost = opened.handle;
  } finally { raw.close(); await raw.completion; }
  assert.equal((await lines.next()).done, true);
  const afterDrop = await pinnedRequest(target, new URL("v1/filesystem", firstGrant.url).pathname, {
    method: "POST", headers: { authorization }, body: JSON.stringify({ op: "read", args: [lost, 0, 1] }), signal: t.signal,
  }, runner);
  assert.equal(JSON.parse(await new Response(afterDrop).text()).error.code, "EBADF");
});

test("cancelling an active exchange closes the channel without replaying it or dispatching queued work", async t => {
  const active = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const sent = [];
  const channel = mountChannel({
    closed: false,
    async send(header, payload) { sent.push(parseRdmaFilesystemRequest(Buffer.concat([header, payload]))); active.resolve(); },
    receive() { return pending.promise; },
    close() { pending.reject(new Error("channel closed")); },
  });
  const scope = { url: "https://127.0.0.1:47861/v1/files/first/", export: "first", token: secret };
  const stop = new AbortController();
  const fetch = channel.bind(scope, stop.signal);
  const post = (op, signal = t.signal) => fetch(new URL("v1/filesystem", scope.url), { method: "POST", body: JSON.stringify({ op, args: [] }), signal });
  const error = new Error("test cancelled");
  const reading = assert.rejects(post("getattr", stop.signal), error);
  await active.promise;
  const queued = assert.rejects(post("getattr"), /channel closed/);
  stop.abort(error);
  await Promise.all([reading, queued]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].scope, createHash("sha256").update(secret).digest("hex"));
  assert.deepEqual(await (await post("closeFile")).json(), { result: null });
  assert.equal(sent.length, 1);
  assert.throws(() => parseRdmaFilesystemRequest(rdmaFilesystemFrame({ export: "first", scope: "invalid" }, Buffer.alloc(0))));
});

test("binary mount replies use the received frame's owned buffer", async t => {
  const data = Buffer.alloc(64 * 1024, 0x2c);
  const frame = rdmaFilesystemFrame({ status: 200, binary: true }, data);
  const handle = rdmaFilesystemFrame({ status: 200, binary: false },
    Buffer.from(JSON.stringify({ result: { handle: "payload", writable: false } })));
  const ok = rdmaFilesystemFrame({ status: 200, binary: false }, Buffer.from('{"result":null}'));
  const frames = [handle, frame, ok];
  const channel = mountChannel({
    closed: false,
    async send() {},
    async receive() { return frames.shift(); },
    close() {},
  });
  const grant = { url: "https://127.0.0.1:47861/v1/files/first/", export: "first", token: secret };
  const fs = openFilesystem(grant.url, { token: grant.token, fetch: channel.bind(grant, t.signal) });
  const file = await fs.open("/payload", { read: true, write: false, append: false, truncate: false });
  const bytes = await file.read(0, data.length);
  assert.equal(bytes.buffer, frame.buffer);
  assert.equal(bytes.byteOffset, frame.byteOffset + frame.length - data.length);
  assert.deepEqual(Buffer.from(bytes), data);
  await fs.close();
});

const helper = await rootRdmaHelper(new URL("../dist/node/", import.meta.url));
for (const mode of ["socket", "mapped"]) {
  test(`the native RoCEv2 channel authenticates ordered round trips with ${mode} buffers`, {
    skip: (!helper || mode === "mapped" && !helper.allocate) && "needs RDMA",
    timeout: 20_000,
  }, async t => {
    const { address } = helper.interfaces[0];
    const allocate = mode === "mapped" ? helper.allocate : undefined;
    const receiver = startRdmaChannel(helper.path, ["listen", address, address, "0", "1024"], secret, t.signal, allocate);
    let sender;
    try {
      const port = await receiver.listening();
      const args = ["connect", address, address, String(port), "1024"];
      const wrong = startRdmaChannel(helper.path, args, "b".repeat(64), t.signal);
      await assert.rejects(wrong.ready());
      await wrong.completion;
      sender = startRdmaChannel(helper.path, args, secret, t.signal, allocate);
      await Promise.all([receiver.ready(), sender.ready()]);
      for (const size of [1, 32, 131_048, 4, 256 * 1024, rdmaFrameBytes]) {
        const message = Buffer.alloc(size, size % 251);
        const head = Math.min(4, size);
        await sender.send(message.subarray(0, head), message.subarray(head));
        if (allocate) await assert.rejects(sender.send(Buffer.of(0)), /Cannot send the RoCEv2 frame/);
        assert.deepEqual(await receiver.receive(), message);
        const reply = Buffer.from(message).reverse();
        await receiver.send(reply);
        assert.deepEqual(await sender.receive(), reply);
      }
      await sender.send(Buffer.from("no reply"));
      assert.equal((await receiver.receive()).toString(), "no reply");
      receiver.close();
      await assert.rejects(sender.receive());
    } finally {
      receiver.close(); sender?.close();
      await Promise.all([receiver.completion, sender?.completion]);
    }
  });
}
