import { fork } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { sharedMemory64LimitMiB } from "../federation/fabric/capabilities.mjs";
import { hostKey, resolveNative } from "../federation/fabric/native.mjs";
import { negotiatedPagePolicy, normalizePolicy, pagerArguments, pagerAttach } from "../federation/fabric/policy.mjs";
import { openPeer } from "../federation/fabric/transport.mjs";

test("page policies map to the native pager's arguments", () => {
  assert.throws(() => pagerArguments({ latencyAware: true }), /requires online learning/);
  assert.throws(() => pagerArguments({ latencyAware: 1 }), /boolean/);
  assert.deepEqual(pagerArguments({ ownership: "logistic", latencyAware: true }).slice(9), [null, 0, false, true]);
  assert.deepEqual(pagerArguments(), [true, true, false, false, 2, false]);
  assert.deepEqual(pagerArguments({ predictor: "off", measure: false }),
    [false, false, false, false, 2, false]);
  const seed = Buffer.from("UKPM");
  assert.throws(() => pagerArguments({ speculativeOwnership: 0 }), /boolean/);
  assert.deepEqual(pagerArguments({ ownership: "logistic", speculativeOwnership: false }, seed).slice(6), [true, seed, "observe"]);
  assert.throws(() => pagerArguments({ ownership: "off" }, seed), /Restoring weights requires logistic ownership/);
  const attach = pagerAttach({ attach: (...args) => args }, { window: 32, compression: "lz4", ownership: "logistic" });
  const memory = new WebAssembly.Memory({ initial: 1 });
  assert.deepEqual(attach(memory, 4, true, seed), [memory, 4, true, true, true, true, false, 32, false, true, seed, "logistic"]);
  assert.deepEqual(pagerArguments({ predictor: "off", ownership: "logistic" }),
    [false, true, false, false, 2, false, true, null, "logistic"]);
  assert.throws(() => normalizePolicy({ predictor: "off", window: 8 }), /Only the window predictor/);
  assert.throws(() => normalizePolicy({ window: 64 }), /2\.\.32/);
  assert.throws(() => normalizePolicy({ compression: "cuda" }), /Unknown page codec/);
});

test("retired page and ownership policies report the supported replacements", () => {
  for (const predictor of ["first-order", "contextual"]) {
    assert.throws(() => pagerArguments({ predictor }), new RegExp(`${predictor}.*retired.*window.*off`));
  }
  assert.throws(() => pagerArguments({ ownership: "heuristic" }), /heuristic.*retired.*logistic.*off/);
  assert.throws(() => normalizePolicy({ predictor: "unknown" }), /Unknown page predictor/);
  assert.throws(() => normalizePolicy({ ownership: "unknown" }), /Unknown ownership policy/);
});

test("the engine's shared memory64 limit is measured without allocating", () => {
  const limit = sharedMemory64LimitMiB();
  assert.ok(limit >= 4096, `limit ${limit}`);
});

async function remote(t, files) {
  const directory = await mkdtemp(join(tmpdir(), "uk-native-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "native", hostKey()), { recursive: true });
  const manifest = {};
  for (const [name, { file, bytes, digest }] of Object.entries(files)) {
    await writeFile(join(directory, "native", hostKey(), file), bytes);
    manifest[name] = { file, sha256: digest ?? createHash("sha256").update(bytes).digest("hex") };
  }
  await writeFile(join(directory, "native/manifest.json"), JSON.stringify({ [hostKey()]: manifest }));
  return directory;
}

test("native artifacts resolve from disk and HTTP remotes after digest checks", async t => {
  const bytes = Buffer.from("#!/bin/sh\nexit 0\n");
  const directory = await remote(t, { tool: { file: "tool", bytes }, bad: { file: "bad", bytes, digest: "0".repeat(64) } });
  const base = pathToFileURL(directory + "/");
  assert.equal((await resolveNative("tool", { base })).path, join(directory, "native", hostKey(), "tool"));
  await assert.rejects(resolveNative("bad", { base }), /digest/);
  assert.match((await resolveNative("absent", { base })).reason, /ships no absent/);

  const downloading = Promise.withResolvers();
  const stalled = Promise.withResolvers();
  let requests = 0;
  const server = createServer(async (request, response) => {
    if (request.url.startsWith("/stall/")) {
      stalled.resolve();
      return;
    }
    if (request.url.endsWith("/tool")) {
      if (++requests === 2) downloading.resolve();
      await downloading.promise;
    }
    try { response.end(await readFile(join(directory, decodeURIComponent(request.url)))); }
    catch { response.writeHead(404).end(); }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const cache = join(directory, "cache");
  const http = new URL(`http://127.0.0.1:${server.address().port}/`);
  const [{ path }, second] = await Promise.all([resolveNative("tool", { base: http, cache }), resolveNative("tool", { base: http, cache })]);
  assert.equal(second.path, path);
  const abort = new AbortController();
  const held = resolveNative("tool", { base: new URL("stall/", http), cache, signal: abort.signal });
  await stalled.promise;
  abort.abort(new Error("cancel native manifest"));
  await assert.rejects(held, /cancel native manifest/);
  assert.deepEqual(await readFile(path), bytes);
  assert.equal((await stat(cache)).mode & 0o777, 0o700);
  assert.equal((await stat(path)).mode & 0o777, 0o700);
  await assert.rejects(resolveNative("bad", { base: http, cache }), /digest/);
  await chmod(cache, 0o755);
  await assert.rejects(resolveNative("tool", { base: http, cache }), /owner-only/);
});

test("the unix transport pairs both fabric streams", { skip: process.platform === "win32" }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "uk-peer-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await chmod(directory, 0o755);
  await assert.rejects(openPeer("primary", { kind: "unix", directory }), /owner-only/);
  await chmod(directory, 0o700);
  let listening;
  const ready = new Promise(resolve => { listening = resolve; });
  const secondary = openPeer("secondary", { kind: "unix", directory }, { onListening: listening });
  await ready;
  const primary = await openPeer("primary", { kind: "unix", directory });
  const remote = await secondary;
  primary.control.write("control");
  primary.paging.write("paging");
  remote.control.resume();
  remote.paging.resume();
  assert.equal(String((await once(remote.control, "data"))[0]), "control");
  assert.equal(String((await once(remote.paging, "data"))[0]), "paging");
  await Promise.all([primary.close(), remote.close()]);
  await assert.rejects(openPeer("primary", { kind: "rdma", directory }), /coordinate exchange/);
});

// Two in-process hosts and the management exchange between them.
function exchangePair() {
  const mail = [new Map(), new Map()], waiting = [new Map(), new Map()];
  const side = me => (channel, value) => {
    const other = 1 - me;
    if (waiting[other].has(channel)) { waiting[other].get(channel)(value); waiting[other].delete(channel); } else mail[other].set(channel, value);
    return mail[me].has(channel) ? mail[me].get(channel) : new Promise(resolve => waiting[me].set(channel, resolve));
  };
  return [side(0), side(1)];
}

async function privateDirs(t, count) {
  return Promise.all(Array.from({ length: count }, async () => {
    const directory = await mkdtemp(join(tmpdir(), "uk-auto-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await chmod(directory, 0o700);
    return directory;
  }));
}

async function negotiatePair(t, { primary = {}, secondary = {}, options = [{}, {}], beforeConnect } = {}) {
  const [a, b] = await privateDirs(t, 2);
  const [toSecondary, toPrimary] = exchangePair();
  const offered = Promise.withResolvers();
  const controller = new AbortController();
  const opening = [];
  function open(role, directory, exchange, transport, overrides) {
    // These source-level remotes ship no native RDMA bridge, even on a host with an active NIC.
    const result = openPeer(role, { kind: "auto", directory, exchange, ...transport }, {
      base: pathToFileURL(directory + "/"), signal: controller.signal, ...overrides,
    });
    opening.push(result);
    return result;
  }
  t.after(async () => {
    controller.abort();
    const results = await Promise.allSettled(opening);
    await Promise.all(results.filter(r => r.status === "fulfilled").map(r => r.value.close()));
  });
  const server = open("secondary", b, (channel, value) => {
    if (channel === "negotiate") offered.resolve(JSON.parse(value));
    return toPrimary(channel, value);
  }, secondary, options[1]);
  if (beforeConnect) await beforeConnect(await Promise.race([offered.promise, server]));
  return Promise.all([open("primary", a, toSecondary, primary, options[0]), server]);
}

test("a failed transport probe rejects before a client waits for the endpoint", async t => {
  const failure = new Error("probe failed before offering an endpoint");
  await assert.rejects(negotiatePair(t, {
    options: [{}, { probeRdma: async () => { throw failure; } }],
    beforeConnect: () => assert.fail("No endpoint was offered"),
  }), error => error === failure);
});

test("negotiation selects TLS with each host's reason when RDMA is unavailable, then lends a region", async t => {
  const [primary, secondary] = await negotiatePair(t);
  assert.equal(primary.kind, "tls");
  assert.equal(secondary.kind, "tls");
  assert.deepEqual(primary.attempts.map(({ kind, control, paging }) => [kind, control, paging]),
    [["rdma", "skipped", "skipped"], ["tls", "ok", "ok"]]);
  if (process.platform !== "linux") assert.match(primary.reason, /this host: RDMA verbs need Linux; peer: RDMA verbs need Linux; using TLS/);
  assert.equal(primary.offers.peer.psk, undefined, "Receipts must not carry the session key");

  // A real operation: lend two pages, take one back dirty, quiesce.
  const { serveQuiescentMemory } = await import("../federation/memory-provider.mjs");
  const pageSize = 65536;
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true });
  Buffer.from(memory.buffer).fill(17);
  const lent = serveQuiescentMemory(memory, { stream: primary.paging, signal: AbortSignal.timeout(10_000) });
  const borrower = secondary.paging;
  borrower.resume();
  const chunks = borrower[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  async function read(size) {
    while (pending.length < size) pending = Buffer.concat([pending, (await chunks.next()).value]);
    const out = pending.subarray(0, size);
    pending = pending.subarray(size);
    return out;
  }
  const frame = (op, page, payload = Buffer.alloc(0)) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(op);
    header.writeUInt32BE(page, 4);
    return Buffer.concat([header, payload]);
  };
  const hello = await read(32);
  assert.equal(hello.readUInt32BE(), 0x554b4602);
  const reply = Buffer.from(hello.subarray(8));
  reply.writeBigUInt64BE(0n, 16);
  borrower.write(Buffer.concat([frame(0x554b4602, 0, reply), frame(2, 1), frame(13, 0)]));
  const grant = await read(8 + pageSize);
  assert.deepEqual([grant.readUInt32BE(), grant.readUInt32BE(4)], [4, 1]);
  assert.deepEqual(await read(8), frame(8, 1));
  borrower.write(frame(11, 1, Buffer.alloc(pageSize, 99)));
  assert.deepEqual(await read(8), frame(13, 0));
  const stats = await lent;
  assert.equal(stats.rawReceived, 1);
  assert.equal(Buffer.from(memory.buffer)[pageSize], 99);
  assert.equal(Buffer.from(memory.buffer)[0], 17);
});

test("a failed RDMA route falls back to TLS on both hosts before any fabric state", async t => {
  const [shared] = await privateDirs(t, 1);
  const available = async () => ({ available: true, gid: "::ffff:10.0.0.1" });
  const unix = role => (transport, { signal }) => openPeer(role, { kind: "unix", directory: shared }, { signal });
  // The secondary's half never connects: it gives up at its own deadline.
  const [primary, secondary] = await negotiatePair(t, { secondary: { rdmaTimeoutMs: 300 }, options: [
    { probeRdma: available, openRdma: async () => { throw new Error("queue pair did not connect"); } },
    { probeRdma: available, openRdma: unix("secondary") },
  ] });
  assert.equal(primary.kind, "tls");
  assert.equal(secondary.kind, "tls");
  const baseline = normalizePolicy({ compression: "lz4" });
  for (const endpoint of [primary, secondary]) assert.equal(negotiatedPagePolicy(baseline, "residency", endpoint), baseline);
  assert.match(primary.reason, /RDMA route failed \(here: queue pair did not connect\); using TLS/);
  assert.match(secondary.reason, /RDMA route failed \(here: RDMA setup exceeded 300 ms\); using TLS/);
  primary.control.write("still one session");
  secondary.control.resume();
  assert.equal(String((await once(secondary.control, "data"))[0]), "still one session");
});

test("both hosts must offer RDMA and pass the route check to use it", async t => {
  const [shared] = await privateDirs(t, 1);
  const available = async () => ({ available: true, gid: "::ffff:10.0.0.1" });
  const unix = role => (transport, { signal }) => openPeer(role, { kind: "unix", directory: shared }, { signal });
  const [primary, secondary] = await negotiatePair(t, { options: [
    { probeRdma: available, openRdma: unix("primary") }, { probeRdma: available, openRdma: unix("secondary") },
  ] });
  assert.equal(primary.kind, "unix");
  assert.deepEqual(primary.attempts, [{ kind: "rdma", control: "ok", paging: "ok" }]);
  assert.match(primary.reason, /Both hosts offered an active RDMA port/);

  const [forcedPrimary] = await negotiatePair(t, { secondary: { rdma: false },
    options: [{ probeRdma: available }, { probeRdma: available }] });
  assert.equal(forcedPrimary.kind, "tls");
  assert.match(forcedPrimary.reason, /peer: RDMA disabled by this host; using TLS/);
});

test("the transport receipt distinguishes control and paging route outcomes", async t => {
  const [shared] = await privateDirs(t, 1);
  const probe = async () => ({ available: true, direct: true, gid: "::ffff:10.0.0.1" });
  const withPagingRoute = (role, passes) => async (transport, { signal }) => {
    const peer = await openPeer(role, { kind: "unix", directory: shared }, { signal });
    peer.paging.wire = { handshake: () => passes };
    return peer;
  };
  const [primary, secondary] = await negotiatePair(t, { options: [
    { probeRdma: probe, openRdma: withPagingRoute("primary", true) },
    { probeRdma: probe, openRdma: withPagingRoute("secondary", false) },
  ] });
  for (const peer of [primary, secondary]) {
    assert.equal(peer.kind, "tls");
    assert.deepEqual(peer.attempts.map(({ kind, control, paging }) => [kind, control, paging]),
      [["rdma", "ok", "failed"], ["tls", "ok", "ok"]]);
  }
});

test("the TLS fallback rejects a peer without the session key", async t => {
  const { connect: tlsConnect } = await import("node:tls");
  const [, peer] = await negotiatePair(t, { async beforeConnect({ tls }) {
    const rogue = tlsConnect({ host: tls.host, port: tls.port, ciphers: "PSK-AES256-GCM-SHA384", maxVersion: "TLSv1.2",
      pskCallback: () => ({ identity: "guess:control", psk: Buffer.alloc(32, 1) }), checkServerIdentity: () => undefined });
    try { await assert.rejects(once(rogue, "secureConnect")); }
    finally { rogue.destroy(); }
  } });
  assert.equal(peer.kind, "tls");
});

test("authenticated TCP only when both hosts declare a private link", async t => {
  const [onlyOne] = await negotiatePair(t, { primary: { encryption: "off" } });
  assert.equal(onlyOne.kind, "tls");

  const [primary, secondary] = await negotiatePair(t, { primary: { encryption: "off" }, secondary: { encryption: "off" } });
  assert.equal(primary.kind, "tcp");
  assert.match(primary.reason, /both hosts declared a private link, using authenticated TCP/);
  // The pager reads these kernel sockets directly: no relay socket in between.
  assert.equal(typeof primary.paging._handle.fd, "number");
  primary.paging.write("page frame");
  secondary.paging.resume();
  assert.equal(String((await once(secondary.paging, "data"))[0]), "page frame");
  secondary.control.write("control frame");
  primary.control.resume();
  assert.equal(String((await once(primary.control, "data"))[0]), "control frame");
});

test("the authenticated TCP server rejects a client without the session key", async t => {
  const { connect } = await import("node:net");
  const [, peer] = await negotiatePair(t, {
    primary: { encryption: "off" }, secondary: { encryption: "off" },
    async beforeConnect({ tcp }) {
      const rogue = connect(tcp.port, tcp.host);
      try {
        await once(rogue, "connect");
        rogue.resume();
        const closed = once(rogue, "close");
        rogue.write(Buffer.concat([Buffer.of(0), Buffer.alloc(32, 7)]));
        await closed;
      } finally { rogue.destroy(); }
    },
  });
  assert.equal(peer.kind, "tcp");
});

test("a fabric pager's ownership weights open in the exported ownership model", async () => {
  const { fabricOwnership } = await import("../federation/fabric/ownership.mjs");
  const { createOwnershipModel } = await import("../federation/ownership-model.mjs");
  const learned = new Float32Array(1307);
  learned[0] = 0.4; learned[1] = 1.5; learned[85] = -0.25;
  const pager = { ownershipWeights: () => learned.slice() };
  const ownership = fabricOwnership(pager, normalizePolicy({ ownership: "logistic" }), { restored: true, checkpoints: 2 });
  assert.equal(ownership.learning, true);
  assert.equal(fabricOwnership(pager, { ownership: "off" }).learning, false);
  assert.throws(() => fabricOwnership(pager, { ownership: "heuristic" }), /retired.*logistic/);
  assert.deepEqual(ownership.model, { restored: true, checkpoints: 2 });
  const fromFabric = await ownership.open({ device: null });
  const reference = await createOwnershipModel({ device: null, weights: learned });
  const pages = [{ page: 17, score: 3 }, { page: 4096, score: -2 }];
  try {
    assert.deepEqual(await fromFabric.predict(pages), await reference.predict(pages));
    assert.deepEqual(await fromFabric.exportWeights(), learned);
  } finally {
    await Promise.all([fromFabric.dispose(), reference.dispose()]);
  }
  assert.throws(() => fabricOwnership({}, normalizePolicy()).weights(), /does not expose ownership weights/);
});

test("pages use the pager's own RDMA queue only when both hosts offer it", async t => {
  const offer = direct => async () => ({ available: true, gid: "::ffff:10.0.0.1", direct });
  const asked = [];
  async function pair(primaryDirect, secondaryDirect, secondary = {}) {
    const [shared] = await privateDirs(t, 1);
    const unix = role => (transport, { signal }) => {
      asked.push(transport.paging);
      return openPeer(role, { kind: "unix", directory: shared }, { signal });
    };
    asked.length = 0;
    await negotiatePair(t, { secondary, options: [
      { probeRdma: offer(primaryDirect), openRdma: unix("primary") }, { probeRdma: offer(secondaryDirect), openRdma: unix("secondary") },
    ] });
    return [...asked];
  }
  assert.deepEqual(await pair(true, true), ["direct", "direct"]);
  // A host with an older pager keeps both on the bridge.
  assert.deepEqual(await pair(true, false), ["bridge", "bridge"]);
  // So does a host that asks for the bridge.
  assert.deepEqual(await pair(true, true, { paging: "bridge" }), ["bridge", "bridge"]);
});

test("the pager's poll budget is validated and passed only when set", () => {
  assert.equal(pagerArguments(normalizePolicy({})).length, 6);
  assert.equal(pagerArguments(normalizePolicy({ pollUs: 0 })).at(-1), 0);
  assert.throws(() => normalizePolicy({ pollUs: 6000 }), /pollUs must be 0\.\.5000/);
});

test("only negotiated direct RDMA activates optional policy settings on the pager", () => {
  const policy = normalizePolicy({ compression: "lz4" }), direct = { kind: "rdma", pagingPath: "direct" };
  assert.deepEqual(negotiatedPagePolicy(policy, "residency", direct), { ...policy, holdUs: 200, placement: "residency" });
  assert.deepEqual(negotiatedPagePolicy(policy, "hold", direct), { ...policy, holdUs: 200 });
  assert.deepEqual(negotiatedPagePolicy(policy, "residency-raw", direct), { ...policy, compression: "off", holdUs: 200, placement: "residency" });
  assert.deepEqual(negotiatedPagePolicy(policy, "hold-raw", direct), { ...policy, compression: "off", holdUs: 200 });
  assert.equal(negotiatedPagePolicy(policy, "raw", direct), policy);
  assert.equal(negotiatedPagePolicy(policy, undefined, direct), policy);
  for (const fallback of [{ kind: "rdma", pagingPath: "bridge" }, { kind: "tcp" }, { kind: "group" }]) {
    assert.equal(negotiatedPagePolicy(policy, "residency", fallback), policy);
    assert.equal(negotiatedPagePolicy(policy, "residency-raw", fallback), policy);
  }
});

test("a page hold is validated and reaches the pager after the poll slot", () => {
  assert.deepEqual(pagerArguments(normalizePolicy({ holdUs: 200 })).slice(6), [false, null, "off", null, 200]);
  assert.deepEqual(pagerArguments(normalizePolicy({ holdUs: 400, hold: "adaptive", pollUs: 100 })).slice(9), [100, 400, true]);
  assert.equal(pagerArguments(normalizePolicy({ holdUs: 0 })).length, 6);
  assert.throws(() => normalizePolicy({ hold: "adaptive" }), /needs holdUs as its ceiling/);
  assert.throws(() => normalizePolicy({ holdUs: 9000 }), /holdUs must be 0\.\.5000/);
});

test("TLS delivers a faulted page while the entire secondary guest process is suspended", { skip: process.platform === "win32" }, async t => {
  const [a, b] = await privateDirs(t, 2);
  const [toSecondary, toPrimary] = exchangePair();
  const guest = fork(new URL("./fixtures/tls-guest-process.mjs", import.meta.url), [b], {
    stdio: ["ignore", "ignore", "inherit", "ipc"], serialization: "advanced",
  });
  const exited = once(guest, "exit");
  const ready = Promise.withResolvers();
  exited.then(([code, signal]) => ready.reject(new Error(`Test guest exited (${code ?? signal})`)), ready.reject);
  guest.on("message", async (message, socket) => {
    if (message.ready) ready.resolve(socket);
    else guest.send({ channel: message.channel, value: await toPrimary(message.channel, message.value) });
  });
  let primary, secondaryPaging;
  try {
    [primary, secondaryPaging] = await Promise.all([openPeer("primary", {
      kind: "auto", directory: a, rdma: false, exchange: toSecondary,
    }), ready.promise]);
    assert.equal(primary.kind, "tls");
    assert.ok(guest.kill("SIGSTOP"));
    const bytes = Buffer.alloc(65536, 173);
    primary.paging.write(bytes);
    const chunks = [];
    let received = 0;
    const stop = AbortSignal.timeout(5000);
    while (received < bytes.length) {
      const chunk = secondaryPaging.read();
      if (chunk) { chunks.push(chunk); received += chunk.length; }
      else await once(secondaryPaging, "readable", { signal: stop });
    }
    assert.deepEqual(Buffer.concat(chunks), bytes);
  } finally {
    guest.kill("SIGCONT");
    secondaryPaging?.destroy();
    if (primary) {
      guest.send({ close: true });
      await primary.close();
    } else guest.kill();
    await exited;
  }
});

test("aborting an outstanding negotiation closes the control and paging listeners", { timeout: 3000 }, async t => {
  const { connect } = await import("node:net");
  const [directory] = await privateDirs(t, 1);
  const offered = Promise.withResolvers(), response = Promise.withResolvers();
  const controller = new AbortController();
  const opening = openPeer("secondary", { kind: "auto", directory, rdma: false, exchange(_, value) {
    offered.resolve(JSON.parse(value).tls);
    return response.promise;
  } }, { signal: controller.signal });
  const cleanup = async () => { response.resolve("{}"); await opening.catch(() => {}); };
  t.after(cleanup);
  const { host, port, pagingPort } = await offered.promise;
  const reason = new Error("lease withdrawn before the primary answered");
  controller.abort(reason);
  await assert.rejects(opening, error => error === reason);
  for (const endpoint of [port, pagingPort]) {
    const socket = connect(endpoint, host);
    try { await assert.rejects(once(socket, "connect"), { code: "ECONNREFUSED" }); }
    finally { socket.destroy(); }
  }
});

test("an authenticated control disconnect closes the unpaired TLS paging relay", { timeout: 3000 }, async t => {
  const { connect: tlsConnect } = await import("node:tls");
  const { connect } = await import("node:net");
  const [directory] = await privateDirs(t, 1);
  const session = "partial-link", psk = Buffer.alloc(32, 69);
  const offered = Promise.withResolvers(), controller = new AbortController();
  const opening = openPeer("secondary", { kind: "auto", directory, rdma: false, exchange(_, value) {
    offered.resolve(JSON.parse(value).tls);
    return JSON.stringify({ version: 1, session, psk: psk.toString("base64"), rdma: { available: false } });
  } }, { signal: controller.signal });
  const { host, port, pagingPort } = await offered.promise;
  const control = tlsConnect({ host, port, ciphers: "PSK-AES256-GCM-SHA384", maxVersion: "TLSv1.2",
    pskCallback: () => ({ identity: session + ":control", psk }), checkServerIdentity: () => undefined });
  t.after(() => { control.destroy(); controller.abort(); });
  await once(control, "secureConnect");
  control.end();
  await assert.rejects(opening, /control disconnected/);
  const page = connect(pagingPort, host);
  try { await assert.rejects(once(page, "connect"), { code: "ECONNREFUSED" }); }
  finally { page.destroy(); }
});

test("aborting a partially connected Unix pair closes the established control socket on either side", { timeout: 3000 }, async t => {
  const { connect, createServer } = await import("node:net");
  const [a, b] = await privateDirs(t, 2);
  const controller = new AbortController();
  const server = createServer();
  t.after(() => server.close());
  server.listen(join(a, "control"));
  await once(server, "listening");
  const connected = once(server, "connection");
  const dial = openPeer("primary", { kind: "unix", directory: a }, { signal: controller.signal });
  const [accepted] = await connected;
  t.after(() => accepted.destroy());
  const listening = Promise.withResolvers();
  const answering = openPeer("secondary", { kind: "unix", directory: b }, { signal: controller.signal, onListening: listening.resolve });
  await listening.promise;
  const client = connect(join(b, "control"));
  await once(client, "connect");
  t.after(() => client.destroy());
  const closed = [accepted, client].map(socket => { socket.resume(); return once(socket, "close"); });
  controller.abort();
  await Promise.all([dial, answering].map(pending => assert.rejects(pending)));
  await Promise.all(closed);
});
