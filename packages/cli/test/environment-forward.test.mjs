import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { parseForward, shellForward } from "../src/environment-forward.ts";
import { requestEnvironment, serveEnvironment } from "../src/environment-session.ts";
import { createEntry, entryPath } from "../src/environment-store.ts";
import { shellDetached, terminalResize } from "../src/environment-terminal.ts";
import { UsageError } from "../src/usage.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";

async function bind() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return [server, server.address().port];
}

async function freePort() {
  const [server, port] = await bind();
  server.close();
  await once(server, "close");
  return port;
}

function guestRecord(id, kind, rest) {
  return Buffer.from("\x1e" + JSON.stringify({ forward: id, kind, ...rest }) + "\n");
}

async function* packets(source) {
  let bytes = Buffer.alloc(0);
  for await (const chunk of source) {
    bytes = Buffer.concat([bytes, chunk]);
    while (bytes.length >= 5) {
      const size = bytes.readUInt32BE(1);
      if (bytes.length < size + 5) break;
      yield { kind: bytes[0], id: bytes.readUInt32BE(5), data: bytes.subarray(9, size + 5) };
      bytes = bytes.subarray(size + 5);
    }
  }
  assert.equal(bytes.length, 0);
}

async function relay(t, onAutoForward) {
  const port = await freePort();
  const controller = new AbortController();
  const sent = new PassThrough();
  const tunnel = await shellForward([{ local: port, guest: 5173 }], frame => { sent.write(frame); }, controller.signal, onAutoForward);
  t.after(async () => { controller.abort(); sent.destroy(); await tunnel.close(); });
  const packet = packets(sent);
  const next = async () => {
    const { value, done } = await packet.next();
    assert.equal(done, false);
    return value;
  };
  const client = () => {
    const socket = connect({ host: "127.0.0.1", port, allowHalfOpen: true });
    t.after(() => socket.destroy());
    return socket;
  };
  return { controller, tunnel, client, next };
}

test("forward options accept decimal ports with an optional guest mapping", () => {
  assert.deepEqual(parseForward("5173"), { local: 5173, guest: 5173 });
  assert.deepEqual(parseForward("1:65535"), { local: 1, guest: 65535 });
  for (const input of ["", "0", "65536", "1:0", "1:65536", "1:", ":1", "-1", "1.5", "1e3", "1\n", " 1", "127.0.0.1:1", "1:2:3"]) {
    assert.throws(() => parseForward(input), UsageError);
  }
});

test("a real loopback socket relays binary data with credit and independent EOFs", async t => {
  const { tunnel, client, next } = await relay(t);
  const socket = client();
  await once(socket, "connect");
  const open = await next();
  assert.equal(open.kind, 6);
  assert.ok(open.id > 0);
  assert.deepEqual(open.data, Buffer.from([0x14, 0x35]));

  const request = Buffer.alloc(65536 + 4000);
  for (let index = 0; index < request.length; index++) request[index] = index % 251;
  socket.end(request);
  const received = [];
  let total = 0;
  while (total < 65536) {
    const { kind, id, data } = await next();
    assert.equal(kind, 7);
    assert.equal(id, open.id);
    assert.ok(data.length > 0 && data.length <= 32768);
    received.push(data);
    total += data.length;
  }
  assert.equal(total, 65536);
  tunnel.stderr(guestRecord(open.id, 10, { credit: 4000 }));
  for (;;) {
    const { kind, id, data } = await next();
    assert.equal(id, open.id);
    if (kind === 8) { assert.equal(data.length, 0); break; }
    assert.equal(kind, 7);
    received.push(data);
  }
  assert.deepEqual(Buffer.concat(received), request);

  const reply = Buffer.from([0xff, 0, 0x1e, 0xa, 0x13]);
  const record = guestRecord(open.id, 7, { data: reply.toString("base64") });
  const dispatch = Buffer.from('\x1e{"id":2,"cancel":true}\n');
  const seen = [tunnel.stderr(Buffer.concat([Buffer.from([0xfe]), record.subarray(0, 4)])),
    tunnel.stderr(record.subarray(4, 12)),
    tunnel.stderr(Buffer.concat([record.subarray(12), dispatch.subarray(0, 3)])),
    tunnel.stderr(dispatch.subarray(3))];
  assert.deepEqual(Buffer.concat(seen), Buffer.concat([Buffer.from([0xfe]), dispatch]));
  assert.deepEqual(await next(), { kind: 10, id: open.id, data: Buffer.from([0, 0, 0, reply.length]) });
  tunnel.stderr(guestRecord(open.id, 8));
  const output = [];
  for await (const bytes of socket) output.push(bytes);
  assert.deepEqual(Buffer.concat(output), reply);
});

test("guest EOF keeps the client input half open, and abort closes an active socket", async t => {
  const { controller, tunnel, client, next } = await relay(t);
  const socket = client();
  const opened = await next();
  const eof = once(socket, "end");
  socket.resume();
  tunnel.stderr(guestRecord(opened.id, 8));
  await eof;
  assert.equal(socket.destroyed, false);
  socket.write("after guest EOF");
  assert.deepEqual(await next(), { kind: 7, id: opened.id, data: Buffer.from("after guest EOF") });
  socket.end();
  assert.deepEqual(await next(), { kind: 8, id: opened.id, data: Buffer.alloc(0) });
  const openSocket = client();
  assert.equal((await next()).kind, 6);
  const eofOnAbort = once(openSocket, "end");
  openSocket.resume();
  controller.abort();
  await Promise.all([eofOnAbort, tunnel.close()]);
});

test("a forward refuses a collision and releases listeners opened earlier", async t => {
  const [occupied, port] = await bind();
  t.after(() => occupied.close());
  const free = await freePort();
  await assert.rejects(shellForward([{ local: free, guest: 1 }, { local: port, guest: 2 }], assert.fail, t.signal),
    new RegExp("127[.]0[.]0[.]1:" + port + ".*already in use"));
  const replacement = await shellForward([{ local: free, guest: 3 }], assert.fail, t.signal);
  await replacement.close();
});

test("the forwarding session admits 64 sockets and another after a reset", async t => {
  const { tunnel, client, next } = await relay(t);
  const clients = Array.from({ length: 64 }, client);
  const opened = [];
  for (const _ of clients) {
    const packet = await next();
    assert.equal(packet.kind, 6);
    opened.push(packet.id);
  }
  assert.equal(new Set(opened).size, clients.length);
  const rejected = client();
  rejected.resume();
  await once(rejected, "end");
  const reset = clients.map(socket => { socket.resume(); return once(socket, "error"); });
  for (const id of opened) tunnel.stderr(guestRecord(id, 9));
  for (const [error] of await Promise.all(reset)) assert.equal(error.code, "ECONNRESET");
  client();
  const replacement = await next();
  assert.equal(replacement.kind, 6);
  assert.equal(opened.includes(replacement.id), false);
});

test("automatic forwarding validates snapshots, falls back on a busy port, and preserves manual streams", async t => {
  const [occupied, busy] = await bind();
  t.after(() => occupied.close());
  const events = new EventEmitter();
  const announcements = [];
  const { controller, tunnel, client, next } = await relay(t, (guest, local) => {
    if (local === undefined) return;
    announcements.push({ guest, local });
    events.emit("mapped", guest, local);
  });
  const transient = await freePort();
  const snapshot = ports => guestRecord(0, 11, { ports });
  const wanted = [...new Set([5173, busy])].sort((a, b) => a - b);
  const mapped = once(events, "mapped");
  const report = snapshot(wanted);
  assert.deepEqual(tunnel.stderr(Buffer.concat([snapshot([transient]), snapshot([]), report.subarray(0, 5)])), Buffer.alloc(0));
  const plain = Buffer.from("shell stderr\n");
  assert.deepEqual(tunnel.stderr(Buffer.concat([report.subarray(5), plain])), plain);
  const [guest, local] = await mapped;
  assert.equal(guest, busy);
  assert.notEqual(local, busy);

  const automatic = connect({ host: "127.0.0.1", port: local });
  t.after(() => automatic.destroy());
  const opened = await next();
  const port = Buffer.alloc(2);
  port.writeUInt16BE(busy);
  assert.deepEqual(opened, { kind: 12, id: opened.id, data: port });

  const manual = client();
  const manualOpen = await next();
  assert.equal(manualOpen.kind, 6);
  for (const invalid of [
    snapshot([65536]), snapshot([1023]), snapshot([5000.5]), snapshot(["5000"]),
    snapshot([5000, 5000]), snapshot([5001, 5000]), snapshot(Array.from({ length: 33 }, (_, i) => i + 6000)),
    guestRecord(0, 11, { ports: [], extra: true }), guestRecord(0, 11, { ports: null }),
    snapshot(wanted),
  ]) {
    assert.deepEqual(tunnel.stderr(invalid), Buffer.alloc(0));
  }
  automatic.write("still mapped");
  assert.deepEqual(await next(), { kind: 7, id: opened.id, data: Buffer.from("still mapped") });
  assert.deepEqual(announcements, [{ guest, local }]);

  const ended = once(automatic, "end");
  automatic.resume();
  tunnel.stderr(snapshot([]));
  assert.deepEqual(await next(), { kind: 9, id: opened.id, data: Buffer.alloc(0) });
  await ended;
  const replacement = await shellForward([{ local, guest: 4 }], assert.fail, t.signal);
  await replacement.close();
  manual.write("manual remains");
  assert.deepEqual(await next(), { kind: 7, id: manualOpen.id, data: Buffer.from("manual remains") });

  const returned = once(events, "mapped");
  tunnel.stderr(Buffer.concat([snapshot([transient]), snapshot([]), snapshot([transient])]));
  assert.deepEqual(await returned, [transient, transient]);
  const beforeAbort = connect({ host: "127.0.0.1", port: transient });
  t.after(() => beforeAbort.destroy());
  assert.equal((await next()).kind, 12);
  assert.deepEqual(announcements, [{ guest, local }, { guest: transient, local: transient }]);
  const aborted = once(beforeAbort, "end");
  beforeAbort.resume();
  controller.abort();
  await tunnel.close();
  await aborted;
  const rebound = await shellForward([{ local: transient, guest: 4 }], assert.fail, t.signal);
  await rebound.close();
});

for (const { dispatch, autoForward, providerLoss } of [
  { dispatch: false, autoForward: false }, { dispatch: true, autoForward: false },
  { dispatch: false, autoForward: true }, { dispatch: true, autoForward: true, providerLoss: true },
]) {
  const mode = dispatch ? "dev-terminal" : "terminal";
  const loss = providerLoss ? " and cleans up after provider loss" : "";
  test(`${autoForward ? "automatic and manual" : "manual"} forwarding survives detachment in ${mode}${loss}`, {
    skip: unixSocketUnavailable,
  }, async t => {
    const port = await freePort();
    const home = await mkdtemp("/tmp/fabric-env-forward-");
    t.after(() => rm(home, { recursive: true, force: true }));
    const path = entryPath(home, "forward");
    const { id } = await createEntry(path, "environment", {
      backend: "native-vm", forwards: [{ local: port, guest: 5173 }], ...(dispatch && { dispatch }), ...(autoForward && { autoForward }),
    }, t.signal);
    const controller = new AbortController();
    const first = new AbortController();
    const dimensions = ["24", "80", "xterm"];
    const ready = Promise.withResolvers(), started = Promise.withResolvers(), exited = Promise.withResolvers();
    const ended = Promise.withResolvers();
    const serving = serveEnvironment(path, id, controller.signal, async () => ({
      ended: ended.promise,
      async run(command, args, io) {
        assert.equal(command, "/run/fabric-span/agent");
        assert.deepEqual(args, [mode, ...(autoForward ? ["--forward-auto"] : []), ...dimensions, "/bin/sh", "-i"]);
        started.resolve(io);
        await exited.promise;
        return { exitCode: 0, processes: [], signal: null };
      }, async close() {},
    }), ready.resolve);
    serving.catch(() => {});
    const call = (action, signal, ...args) => requestEnvironment(path, id, action, signal, ...args);
    const initialInput = new PassThrough();
    const output = [], log = [];
    const announced = Promise.withResolvers(), replayed = Promise.withResolvers();
    let noticeCount = 0;
    const stderr = new Writable({ write(bytes, _, done) {
      output.push(Buffer.from(bytes));
      const match = /http:\/\/127[.]0[.]0[.]1:(\d+)/.exec(bytes.toString());
      if (match && ++noticeCount === 1) announced.resolve({ notice: bytes.toString(), local: Number(match[1]) });
      if (bytes.toString().includes("kept")) replayed.resolve();
      done();
    } });
    const job = { update() {}, exited() {}, output(bytes) { log.push(Buffer.from(bytes)); } };
    let socket, automatic;
    try {
      await Promise.race([ready.promise, serving]);
      const initial = call("shell", first.signal, dimensions, initialInput, stderr, stderr, job);
      initial.catch(() => {});
      const io = await Promise.race([started.promise, initial, serving]);
      const autoPort = await freePort();
      await io.onStderr(guestRecord(0, 11, { ports: [autoPort] }));
      const discovery = autoForward ? await Promise.race([announced.promise, initial, serving]) : undefined;
      first.abort(shellDetached);
      assert.equal(await initial, 0);
      await call("ready", t.signal);

      socket = connect({ host: "127.0.0.1", port });
      const toGuest = packets(io.stdin);
      const opened = (await toGuest.next()).value;
      assert.equal(opened.kind, 6);
      assert.deepEqual(opened.data, Buffer.from([0x14, 0x35]));
      const data = once(socket, "data");
      const reply = Buffer.from("dev server while detached");
      await io.onStderr(Buffer.concat([Buffer.from("agent stderr: "), guestRecord(opened.id, 7, { data: reply.toString("base64") })]));
      await io.onStderr(Buffer.from("kept\n"));
      assert.deepEqual((await data)[0], reply);
      assert.equal((await toGuest.next()).value.kind, 10);
      if (discovery) {
        assert.match(discovery.notice, new RegExp(`guest port ${autoPort}\\b`));
        automatic = connect({ host: "127.0.0.1", port: discovery.local });
        const autoOpen = (await toGuest.next()).value;
        assert.equal(autoOpen.kind, 12);
        assert.equal(autoOpen.data.readUInt16BE(0), autoPort);
      } else {
        const unclaimed = await shellForward([{ local: autoPort, guest: 4 }], assert.fail, t.signal);
        await unclaimed.close();
      }

      const reattached = call("shell", t.signal, dimensions, undefined, stderr, stderr, job);
      reattached.catch(() => {});
      assert.deepEqual((await io.stdin[Symbol.asyncIterator]().next()).value, terminalResize(24, 80));
      await Promise.race([replayed.promise, reattached, serving]);
      const sockets = [socket, automatic].filter(Boolean).map(socket => {
        const closed = once(socket, "end");
        socket.resume();
        return closed;
      });
      if (providerLoss) ended.resolve();
      exited.resolve();
      if (providerLoss) {
        await assert.rejects(reattached, /could not confirm exit/);
        await serving;
      } else assert.equal(await reattached, 0);
      await Promise.all(sockets);
      const notice = discovery?.notice ?? "";
      const expected = notice + notice + "agent stderr: kept\n";
      assert.equal(Buffer.concat(output).toString(), expected);
      assert.equal(Buffer.concat(log).toString(), expected);
      const replacement = await shellForward(
        [{ local: port, guest: 4 }, ...(discovery ? [{ local: discovery.local, guest: 5 }] : [])], assert.fail, t.signal);
      await replacement.close();
    } finally {
      automatic?.destroy();
      socket?.destroy();
      initialInput.destroy();
      first.abort();
      exited.resolve();
      controller.abort();
      await serving;
    }
  });
}
