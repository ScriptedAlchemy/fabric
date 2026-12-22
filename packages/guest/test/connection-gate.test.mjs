import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { duplexPair } from "node:stream";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { connectionScheduler, connectionWatch, gateFrames, gateRequests } from "../src/connection-gate.ts";

const syn = 0x02, ack = 0x10;
const small = { perSecond: 30, burst: 50, pending: 64, guestPending: 128 };

/** An outgoing guest frame behind the 32-bit length QEMU's filter-redirector writes. */
function packet({ from = "10.0.2.15", to = "104.16.0.1", port = 40_000, flags = syn, protocol = 6, toPort = 443, body = "" }) {
  const v6 = to.includes(":"), ip = Buffer.alloc(v6 ? 40 : 20);
  const transport = Buffer.alloc(protocol === 6 ? 20 : 8);
  transport.writeUInt16BE(port, 0);
  transport.writeUInt16BE(toPort, 2);
  if (protocol === 6) transport[13] = flags;
  if (v6) {
    ip[0] = 0x60;
    ip[6] = protocol;
    const [head, tail] = to.split("::").map(part => part.split(":").filter(Boolean).map(word => Number.parseInt(word, 16)));
    head.forEach((word, i) => ip.writeUInt16BE(word, 24 + i * 2));
    tail.forEach((word, i) => ip.writeUInt16BE(word, 40 - (tail.length - i) * 2));
  } else {
    ip[0] = 0x45;
    ip[9] = protocol;
    ip.set(from.split(".").map(Number), 12);
    ip.set(to.split(".").map(Number), 16);
  }
  const ethernet = Buffer.alloc(14);
  ethernet.writeUInt16BE(v6 ? 0x86dd : 0x0800, 12);
  const frame = Buffer.concat([ethernet, ip, transport, Buffer.from(body)]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(frame.length);
  return Buffer.concat([length, frame]);
}

/** A clock the test moves. Timers fire as it passes them. */
function clock(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let at = 0;
  return { now: () => at, async advance(ms) {
    for (const end = at + ms; at < end;) {
      const step = Math.min(10, end - at);
      at += step;
      t.mock.timers.tick(step);
      await settle();
    }
  } };
}

async function settle() { for (let i = 0; i < 6; i++) await turn(); }

/** One guest's gate, with QEMU's two sockets held by the test. */
function gated(guest, now, onFrame = () => {}, read = async () => { throw new Error("no socket table"); }) {
  const [qemuOut, out] = duplexPair(), [qemuIn, back] = duplexPair();
  const frames = [];
  let data = Buffer.alloc(0);
  qemuIn.on("data", chunk => {
    data = Buffer.concat([data, chunk]);
    while (data.length >= 4 && data.length >= 4 + data.readUInt32BE(0)) {
      const end = 4 + data.readUInt32BE(0);
      frames.push(data.subarray(0, end));
      onFrame(data.subarray(0, end));
      data = data.subarray(end);
    }
  });
  gateFrames(out, back, guest, { now, track: connectionWatch(read, now) });
  // Nothing may answer for the network. A reset would make some clients retry at once.
  qemuOut.on("data", () => assert.fail("the gate answered the guest"));
  return { frames, qemuOut, send: (...packets) => qemuOut.write(Buffer.concat(packets)) };
}

test("a guest's connection flood reaches the network at the limit, each connection once", { timeout: 60_000 }, async t => {
  const time = clock(t);
  // What a cold pnpm install did: hundreds of connections at once, spread over the registry's IPv4 and IPv6 addresses.
  const target = i => i % 2 ? `104.16.0.${i % 24}` : `2606:4700::${(0x6810 + i % 24).toString(16)}`;
  const opens = Array.from({ length: 400 }, (_, i) => ({ to: target(i), port: 40_000 + i }));
  const server = createServer(socket => socket.on("error", () => {}).resume()).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  let accepted = 0;
  server.on("connection", () => { accepted++; });
  const sockets = [];
  t.after(() => sockets.forEach(socket => socket.destroy()));
  // Stands in for QEMU's user networking: every opening packet it gets becomes a host connection, here to the listener.
  const guest = gated(connectionScheduler(small, time.now)(), time.now, frame => {
    const transport = frame.readUInt16BE(16) === 0x86dd ? 58 : 38;
    if (frame[transport + 13] === syn) sockets.push(connect(server.address().port, "127.0.0.1"));
  });
  const opened = async count => {
    while (accepted < count) await turn();
    await settle();
    assert.equal(accepted, count);
    assert.equal(guest.frames.length, count);
  };
  guest.send(...opens.map(packet));
  await opened(50);
  const at = frame => frame.readUInt16BE(16) === 0x86dd ? 58 : 38;
  const opening = () => guest.frames.filter(frame => frame[at(frame) + 13] === syn).map(frame => frame.readUInt16BE(at(frame)));
  // While a connection waits, the guest repeats its opening packet. That neither passes the gate nor counts twice.
  const second = async () => {
    const started = new Set(opening());
    guest.send(...opens.filter(({ port }) => !started.has(port)).map(packet));
    await time.advance(1000);
  };
  // Within the five seconds that an unanswered connection counts for the host.
  for (let i = 0; i < 4; i++) await second();
  await opened(64);
  const answered = new Set();
  const answer = () => {
    const ports = opening().filter(port => !answered.has(port));
    guest.send(...ports.map(port => { answered.add(port); return packet({ ...opens[port - 40_000], flags: ack }); }));
  };
  // The quiet spell refilled the burst.
  answer();
  await settle();
  assert.equal(opening().length, 64 + 50);
  while (opening().length < 400) {
    const before = opening().length;
    answer();
    await second();
    assert.ok(opening().length - before <= 31, `${opening().length - before} connections in one second`);
    assert.ok(opening().length > before);
  }
  await settle();
  const keys = guest.frames.map(frame => frame.toString("latin1"));
  assert.equal(new Set(keys).size, keys.length, "no connection was opened twice");
});

test("guests share the host's limit and take turns", { timeout: 30_000 }, async t => {
  const time = clock(t), guestConnections = connectionScheduler({ perSecond: 40, burst: 100, pending: 140, guestPending: 128 }, time.now);
  const started = [];
  const guests = ["a", "b", "c", "d"].map(name => {
    const guest = guestConnections();
    for (let i = 0; i < 100; i++) guest.request(() => { started.push(name); });
    return guest;
  });
  const count = name => started.filter(entry => entry === name).length;
  assert.deepEqual([count("a"), count("b")], [64, 36], "one guest cannot take every pending place");
  await time.advance(900);
  assert.equal(started.length, 136);
  assert.deepEqual([count("b"), count("c"), count("d")], [48, 12, 12]);
  await time.advance(3000);
  assert.equal(started.length, 140, "recent unanswered connections on the host");
  // After five seconds they only count for the guest that opened them.
  await time.advance(20_000);
  assert.deepEqual(["a", "b", "c", "d"].map(count), [64, 64, 64, 64]);
  // A guest that exits starts nothing more.
  guests[0].close();
  await time.advance(5000);
  assert.equal(count("a"), 64);
  assert.equal(guests[0].request(() => {}), false);
});

test("guests whose connections nobody answers do not hold up another guest", { timeout: 60_000 }, async t => {
  const time = clock(t), guestConnections = connectionScheduler(undefined, time.now);
  // Each stuck guest asks for more than it may have pending, for longer than QEMU keeps trying.
  const stuck = Array.from({ length: 5 }, () => guestConnections());
  let opened = 0;
  for (let second = 0; second < 90; second++) {
    for (const guest of stuck) for (let i = 0; i < 50; i++) guest.request(() => { opened++; });
    await time.advance(1000);
  }
  assert.ok(opened > 512, `${opened} unanswered connections`);
  const asked = time.now(), started = [], healthy = guestConnections();
  for (let i = 0; i < 20; i++) healthy.request(settled => { started.push(time.now() - asked); settled(); });
  await time.advance(6000);
  assert.equal(started.length, 20);
});

test("a connection cannot skip the limit as fragments or by an IPv4 address written as IPv6", { timeout: 10_000 }, async t => {
  const time = clock(t), connections = connectionScheduler({ perSecond: 1, burst: 1, pending: 9, guestPending: 9 }, time.now)();
  const guest = gated(connections, time.now);
  connections.request(settled => settled());
  const fragment = (bits, options) => {
    const bytes = packet(options);
    bytes.writeUInt16BE(bits, 4 + 14 + 6);
    return bytes;
  };
  // TCP never needs fragments, so none passes. Datagrams and local peers keep theirs.
  const local = fragment(0x2000, { to: "192.168.1.20" }), datagram = fragment(1, { protocol: 17 });
  const loopback = packet({ to: "::1" });
  guest.send(fragment(0x2000, {}), fragment(1, {}), fragment(0x2001, {}), local, datagram, loopback, packet({ to: "::ffff:c0a8:114" }));
  await settle();
  assert.deepEqual(guest.frames, [local, datagram, loopback, packet({ to: "::ffff:c0a8:114" })]);
  const mapped = ["::ffff:c633:6401", "64:ff9b::c633:6401"].map(to => packet({ to }));
  guest.send(...mapped);
  await settle();
  assert.equal(guest.frames.length, 4, "they wait like any other connection");
  await time.advance(1000);
  guest.send(...mapped.slice(1));
  await time.advance(1000);
  assert.deepEqual(guest.frames.slice(4), mapped);
});

test("local peers, DNS and open connections pass while new connections wait", { timeout: 10_000 }, async t => {
  const time = clock(t);
  const connections = connectionScheduler({ perSecond: 1, burst: 1, pending: 1, guestPending: 1 }, time.now)();
  const guest = gated(connections, time.now);
  connections.request(settled => settled());
  const local = ["10.0.2.2", "172.20.0.1", "192.168.1.20", "100.100.1.1", "169.254.1.1", "fd00::1", "fe80::2", "ff02::1"]
    .map(to => packet({ to }));
  const dns = packet({ to: "10.0.2.3", protocol: 17, toPort: 53 });
  const data = packet({ flags: ack, body: "x".repeat(1000) }), arp = Buffer.concat([Buffer.from([0, 0, 0, 42]), Buffer.alloc(42, 1)]);
  const held = packet({ port: 50_000 }), quic = packet({ to: "104.16.0.9", protocol: 17, body: "one" });
  const passing = [...local, dns, data, arp];
  const bytes = Buffer.concat([held, ...passing.slice(0, 5), quic, ...passing.slice(5)]);
  // Packets arrive split anywhere.
  for (let at = 0; at < bytes.length; at += 37) {
    guest.qemuOut.write(bytes.subarray(at, at + 37));
    await turn();
  }
  await settle();
  assert.deepEqual(guest.frames, passing);
  await time.advance(1000);
  assert.deepEqual(guest.frames.at(-1), held);
  guest.send(packet({ port: 50_000, flags: ack }));
  await time.advance(1000);
  assert.deepEqual(guest.frames.at(-1), quic);
  // Later datagrams of that flow need no turn until it has been idle for a minute.
  const later = packet({ to: "104.16.0.9", protocol: 17, body: "two" });
  guest.send(later);
  await settle();
  assert.deepEqual(guest.frames.at(-1), later);
  const count = guest.frames.length;
  await time.advance(500);
  guest.send(packet({ to: "104.16.0.10", protocol: 17 }));
  await settle();
  assert.equal(guest.frames.length, count);
});

test("an unanswered connection gives its place back after QEMU gives up, and a guest's queue is bounded", { timeout: 30_000 }, async t => {
  const time = clock(t), plenty = { perSecond: 100_000, burst: 1000, pending: 512, guestPending: 1 };
  const guest = gated(connectionScheduler(plenty, time.now)(), time.now);
  const opened = () => guest.frames.filter(frame => frame[38 + 13] === syn).length;
  const opens = Array.from({ length: 400 }, (_, i) => ({ port: 10_000 + i }));
  guest.send(...opens.map(packet));
  await settle();
  assert.equal(opened(), 1);
  // The first 256 behind it wait. The guest repeats every opening packet, and none of the rest finds room.
  for (let second = 0; second < 74; second++) {
    await time.advance(1000);
    guest.send(...opens.slice(1, 300).map(packet));
  }
  assert.equal(opened(), 1);
  await time.advance(1000);
  assert.equal(opened(), 2);
  for (const open of opens) guest.send(packet({ ...open, flags: ack })), await settle();
  assert.equal(opened(), 1 + 256);
});

test("a connection the guest gave up while it waited takes no turn", { timeout: 10_000 }, async t => {
  const time = clock(t), one = { perSecond: 1000, burst: 1, pending: 1, guestPending: 1 };
  const guest = gated(connectionScheduler(one, time.now)(), time.now);
  const first = { port: 1 }, abandoned = { port: 2 }, patient = { port: 3 };
  guest.send(...[first, abandoned, patient].map(packet));
  // The guest's repeats at 1, 3 and 7 seconds.
  for (const wait of [1000, 2000, 4000]) {
    await time.advance(wait);
    guest.send(packet(patient));
  }
  await time.advance(5000);
  guest.send(packet({ ...first, flags: ack }));
  await settle();
  assert.deepEqual(guest.frames, [packet(first), packet(patient), packet({ ...first, flags: ack })]);
  // The same port can ask again.
  guest.send(packet({ ...patient, flags: ack }), packet(abandoned));
  await time.advance(10);
  assert.deepEqual(guest.frames.at(-1), packet(abandoned));
});

test("a launcher that dials for its guest starts one connection for each turn", { timeout: 10_000 }, async t => {
  const time = clock(t);
  const [launcher, channel] = duplexPair();
  let turns = "";
  launcher.on("data", data => { turns += data; });
  gateRequests(channel, connectionScheduler({ perSecond: 1, burst: 2, pending: 9, guestPending: 5 }, time.now)());
  launcher.write("?????");
  await settle();
  assert.equal(turns, "!!");
  await time.advance(5000);
  assert.equal(turns, "!!!", "three are unanswered");
  launcher.write("..");
  await settle();
  assert.equal(turns, "!!!!!");
});

/** Drives the gate with the real limits. `serve` decides what the network does with each new connection. */
function installer(t, serve) {
  const time = clock(t), started = [], connecting = new Map();
  const guest = gated(connectionScheduler(undefined, time.now)(), time.now, frame => {
    if (frame[38 + 13] !== syn) return;
    const port = frame.readUInt16BE(38);
    started.push(time.now());
    serve(port, frame);
  }, async () => {
    const peers = new Map();
    // 104.16.0.1:443 as /proc/net/tcp prints it.
    if (connecting.size) peers.set("01001068:01BB", connecting.size);
    return peers;
  });
  const busiest = ms => Math.max(...started.map(from => started.filter(at => at >= from && at < from + ms).length));
  return { time, guest, started, connecting, busiest };
}

test("a client that retries at once after every reset stays within the limit", { timeout: 60_000 }, async t => {
  let port = 1000, refused = 0;
  const retry = () => { port = port === 60_000 ? 1000 : port + 1; storm.guest.send(packet({ port })); };
  // The guest acknowledges nothing when a connection is refused. It opens the next one.
  const storm = installer(t, () => { refused++; setImmediate(retry); });
  for (let i = 0; i < 128; i++) retry();
  await storm.time.advance(20_000);
  assert.ok(storm.busiest(1000) <= 100 + 20, `${storm.busiest(1000)} connections in one second`);
  assert.ok(refused <= 100 + 20 * 20, `${refused} connections in 20 seconds`);
  // Refusals free their places, so the client is held to the rate and not shut out.
  assert.ok(refused >= 20 * 19, `${refused} connections in 20 seconds`);
});

test("a normal install's connections all open, the first hundred at once", { timeout: 30_000 }, async t => {
  const install = installer(t, port => setImmediate(() => install.guest.send(packet({ port, flags: ack }))));
  const ports = Array.from({ length: 200 }, (_, i) => 20_000 + i);
  // Linux repeats an unanswered opening packet after 1 and 3 seconds.
  for (const wait of [1000, 2000, 2100]) {
    install.guest.send(...ports.slice(install.started.length).map(port => packet({ port })));
    await install.time.advance(wait);
  }
  assert.equal(install.started.length, 200);
  assert.equal(install.started.filter(at => at <= 10).length, 100);
});

test("connections the guest gave up stay counted while the host still tries them", { timeout: 60_000 }, async t => {
  const silent = installer(t, port => silent.connecting.set(port, true));
  let port = 1000;
  // Each second a client opens 200 connections that nobody answers, and gives them up.
  for (let second = 0; second < 30; second++) {
    silent.guest.send(...Array.from({ length: 200 }, () => packet({ port: ++port })));
    await silent.time.advance(1000);
  }
  assert.equal(silent.connecting.size, 128, "one source takes half of its guest's places");
  await silent.time.advance(2000);
  // The host drops them. Their places come back without a word from the guest.
  silent.connecting.clear();
  await silent.time.advance(600);
  silent.guest.send(...Array.from({ length: 50 }, () => packet({ port: ++port })));
  await silent.time.advance(100);
  assert.equal(silent.connecting.size, 50);
});

/** Jobs of one guest behind the real limits. A job in a storm opens a connection as soon as its last one is reset. */
function jobs(t, { silent = false } = {}) {
  const time = clock(t), started = new Map(), connecting = new Map();
  const guest = gated(connectionScheduler(undefined, time.now)(), time.now, frame => {
    if (frame[38 + 13] !== syn) return;
    const from = [...frame.subarray(30, 34)].join("."), port = frame.readUInt16BE(38);
    started.get(from).push(time.now());
    if (from === "10.0.2.130") {
      if (silent) connecting.set(port, true);
      else setImmediate(storm);
    } else setImmediate(() => guest.send(packet({ from, port, flags: ack })));
  }, async () => new Map(connecting.size ? [["01001068:01BB", connecting.size]] : []));
  let next = 1000;
  function storm(count = 1) {
    guest.send(...Array.from({ length: count }, () => packet({ from: "10.0.2.130", port: next = next === 60_000 ? 1000 : next + 1 })));
  }
  started.set("10.0.2.130", []);
  return { time, guest, storm, stormed: started.get("10.0.2.130"),
    /** Opens a normal job's connections, repeating those that wait as Linux does, and returns how long the last took. */
    async open(from, count) {
      const mine = [], at = time.now();
      started.set(from, mine);
      const all = Array.from({ length: count }, (_, i) => ({ from, port: 20_000 + i }));
      while (mine.length < count) {
        guest.send(...all.slice(mine.length).map(packet));
        await time.advance(500);
        assert.ok(time.now() - at < 60_000, `${mine.length} of ${count} connections opened in a minute`);
      }
      return mine.at(-1) - at;
    } };
}

test("a job's connections open as fast beside a storming job as alone", { timeout: 60_000 }, async t => {
  const alone = await jobs(t).open("10.0.2.131", 350);
  t.mock.timers.reset();
  const { time, storm, stormed, open } = jobs(t);
  storm(200);
  await time.advance(60_000);
  const before = stormed.length;
  assert.ok(before >= 20 * 50, `a storm alone keeps the rate, ${before} connections in a minute`);
  assert.ok(before <= 100 + 20 * 60);
  const beside = await open("10.0.2.131", 350);
  assert.ok(beside <= alone * 1.1, `${beside} ms beside the storm, ${alone} ms alone`);
  // The clients behind the storm keep opening while the burst refills.
  for (let i = 0; i < 20; i++) {
    storm(20);
    await time.advance(500);
  }
  assert.ok(stormed.length >= before + 20 * 4, "the storm goes on in the time nobody else needs");
});

test("a job whose connections nobody answers leaves places for the others", { timeout: 60_000 }, async t => {
  const { time, storm, open } = jobs(t, { silent: true });
  for (let second = 0; second < 30; second++) {
    storm(200);
    await time.advance(1000);
  }
  assert.ok(await open("10.0.2.131", 100) <= 10_000);
});

test("two jobs using one port to one server are two connections", async t => {
  const time = clock(t), one = { perSecond: 1, burst: 1, pending: 9, guestPending: 9 };
  const guest = gated(connectionScheduler(one, time.now)(), time.now);
  const both = ["10.0.2.130", "10.0.2.131"].map(from => packet({ from }));
  guest.send(...both);
  await settle();
  assert.deepEqual(guest.frames, both.slice(0, 1), "the second takes a turn of its own");
  await time.advance(1000);
  assert.deepEqual(guest.frames, both);
});

test("a guest that invents source addresses gets one guest's turns and a bounded queue", async t => {
  const time = clock(t), guestConnections = connectionScheduler({ perSecond: 10, burst: 1, pending: 512, guestPending: 256 }, time.now);
  const started = [], forger = guestConnections(), honest = guestConnections();
  let accepted = 0;
  for (let i = 0; i < 100_000; i++) accepted += forger.request(settled => { started.push("forger"); settled(); }, undefined, String(i));
  assert.ok(accepted <= 1024, `${accepted} connections wait`);
  for (let i = 0; i < 20; i++) honest.request(settled => { started.push("honest"); settled(); });
  await time.advance(4000);
  assert.ok(started.filter(name => name === "honest").length >= 19, started.join());
});
