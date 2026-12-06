import { spawn } from "node:child_process";
import { on, once } from "node:events";
import { lstat, rm } from "node:fs/promises";
import { connect, createServer, isIP } from "node:net";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { connect as tlsConnect, createServer as tlsCreateServer } from "node:tls";
import { rdma as probeRdma } from "./capabilities.mjs";
import { loadAddon, resolveNative } from "./native.mjs";

export const channels = ["control", "paging"];

async function privateDirectory(directory) {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) {
    throw new Error("Fabric sockets need an owner-only directory");
  }
}

async function connectWhenReady(path, signal, child) {
  for (;;) {
    signal?.throwIfAborted();
    if (child && child.exitCode !== null) throw new Error(`RDMA bridge exited with ${child.exitCode}`);
    const info = await lstat(path).catch(() => null);
    if (info?.isSocket()) {
      const socket = connect(path);
      try {
        await once(socket, "connect", { signal });
        return socket;
      } catch (error) {
        socket.destroy();
        if (error.code !== "ENOENT" && error.code !== "ECONNREFUSED") throw error;
      }
    }
    await delay(20, undefined, { signal });
  }
}

// One RDMA reliable-connected queue pair per channel. The bridge relays a
// private UNIX stream over verbs SEND/RECV. Only its queue coordinates leave
// through `exchange`. Its stdin stays open for the life of this process, so
// the bridge exits with its owner.
function checkCoordinates(remote, channel, peerAddress) {
  if (remote.startsWith("error ")) throw new Error(`peer: ${remote.slice(6)}`);
  const [qpn, psn, mtu, gid] = remote.split(" ");
  const mapped = gid?.startsWith("::ffff:") ? gid.slice(7) : gid;
  if (!(Number(qpn) > 0 && Number(qpn) < 2 ** 24 && Number(psn) >= 0 && Number(psn) < 2 ** 24 &&
      Number(mtu) >= 1 && Number(mtu) <= 5 && isIP(mapped ?? "") && (!peerAddress || mapped === peerAddress))) {
    throw new Error(`Unexpected RDMA peer coordinates for ${channel}`);
  }
  return gid;
}

// The paging stream inside the pager itself: a verbs queue pair the pager
// thread polls, with no bridge process or socket between a fault and the NIC.
// attach() takes the returned `wire` in place of a socket.
async function directPaging({ device, port = 1, gidIndex = 5, peerAddress, exchange, base }) {
  let wire, sent = false;
  try {
    const { exports: addon, reason } = await loadAddon("pager", { base });
    if (typeof addon?.openWire !== "function") throw new Error(reason ?? "this pager was built without libibverbs");
    wire = addon.openWire(device, port, gidIndex);
    sent = true;
    const remote = String(await exchange("paging", wire.local)).trim();
    const gid = checkCoordinates(remote, "paging", peerAddress);
    wire.connect(remote);
    const receipt = { channel: "paging", sent: 0, received: 0,
      log: [`RDMA direct connected ${wire.local.split(" ")[3]} -> ${gid}`] };
    return {
      // Stands where a socket would; the pager owns all I/O on the wire.
      socket: { wire, pause() {}, end() {}, destroy() {} }, receipt,
      async close() {
        Object.assign(receipt, wire.stats(), { exitCode: 0 });
        wire.close();
        receipt.log.push(`RDMA stream sent ${receipt.sent} received ${receipt.received} bytes`);
        return receipt;
      },
    };
  } catch (error) {
    wire?.close();
    if (!sent) void exchange("paging", `error ${error.message}`).catch(() => {});
    throw error;
  }
}

async function rdmaChannel(channel, { directory, device, port = 1, gidIndex = 5, peerAddress, exchange, pollUs = channel === "paging" ? 40 : 0, base, signal }) {
  const bridge = await resolveNative("rdma-link", { base });
  if (!bridge.path) throw new Error(bridge.reason);
  const path = join(directory, `${channel}.rdma`);
  await rm(path, { force: true });
  const args = ["listen", path, device, String(port), String(gidIndex), ...(pollUs ? [String(pollUs)] : [])];
  const child = spawn(bridge.path, args, { stdio: ["pipe", "pipe", "pipe"] });
  const receipt = { channel, sent: 0, received: 0, log: [] };
  const exited = once(child, "exit").then(([code]) => code);
  createInterface({ input: child.stderr }).on("line", line => {
    receipt.log.push(line);
    const match = /RDMA stream sent (\d+) received (\d+) bytes/.exec(line);
    if (match) Object.assign(receipt, { sent: Number(match[1]), received: Number(match[2]) });
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const aborted = () => child.kill();
  signal?.addEventListener("abort", aborted, { once: true });
  let sent = false;
  try {
    const first = await Promise.race([lines.next(), exited.then(code => { throw new Error(`RDMA bridge exited with ${code}: ${receipt.log.join(" ")}`); })]);
    const local = first.value?.trim();
    if (!/^\d+ \d+ \d \S+$/.test(local ?? "")) throw new Error("RDMA bridge did not report queue coordinates");
    sent = true;
    const remote = String(await exchange(channel, local)).trim();
    checkCoordinates(remote, channel, peerAddress);
    child.stdin.write(remote + "\n");
    const socket = await connectWhenReady(path, signal, child);
    return {
      socket, receipt,
      async close() {
        socket.end();
        let timer;
        const timeout = new Promise(resolve => { timer = setTimeout(resolve, 10_000, "timeout"); });
        const code = await Promise.race([exited, timeout]).finally(() => clearTimeout(timer));
        if (code === "timeout") child.kill();
        child.stdin.end();
        receipt.exitCode = code;
        return receipt;
      },
      exited,
    };
  } catch (error) {
    child.kill();
    // Answer in place of coordinates, so the peer fails now rather than at its deadline.
    if (!sent) void exchange(channel, `error ${error.message}`).catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener("abort", aborted);
  }
}

async function openUnixPair(role, paths, signal, onListening) {
  const setup = new AbortController();
  const stop = signal ? AbortSignal.any([signal, setup.signal]) : setup.signal;
  stop.throwIfAborted();
  const servers = [], sockets = [];
  const opening = paths.map(async path => {
    let socket;
    if (role === "secondary") {
      const server = createServer({ pauseOnConnect: true });
      servers.push(server);
      const connection = once(server, "connection", { signal: stop });
      server.listen({ path, signal: stop });
      [socket] = await connection;
    } else {
      socket = await connectWhenReady(path, stop);
    }
    sockets.push(socket);
    return socket;
  });
  try {
    const ready = Promise.all(servers.map(server => once(server, "listening", { signal: stop })));
    const [pair] = await Promise.all([Promise.all(opening), ready.then(() => {
      if (role === "secondary") onListening?.();
    })]);
    return pair;
  } catch (error) {
    setup.abort(error);
    await Promise.allSettled(opening);
    for (const socket of sockets) socket.destroy();
    throw error;
  } finally {
    for (const server of servers) if (server.listening) server.close();
  }
}

async function openRdma(transport, options) {
  if (typeof transport.exchange !== "function") throw new TypeError("RDMA transport needs a coordinate exchange");
  // transport.paging: "direct" (verbs inside the pager) or "bridge" (rdma-link).
  // Both hosts must choose alike; negotiation does, from both offers. Without
  // negotiation the default is direct whenever this pager build supports it.
  const pager = transport.paging === "bridge" ? undefined : await loadAddon("pager", { base: options.base });
  const direct = transport.paging === "direct" || (transport.paging === undefined && typeof pager?.exports?.openWire === "function");
  const opened = [];
  try {
    for (const channel of channels) {
      opened.push(channel === "paging" && direct ? await directPaging({ ...transport, ...options })
        : await rdmaChannel(channel, { ...transport, ...options }));
    }
  } catch (error) {
    await Promise.allSettled(opened.map(link => link.close()));
    error.channel = channels[opened.length];
    throw error;
  }
  const [control, paging] = opened;
  return {
    control: control.socket, paging: paging.socket, kind: "rdma",
    pagingPath: direct ? "direct" : "bridge",
    bridges: opened.map(link => link.receipt),
    close: () => Promise.all(opened.map(link => link.close())),
  };
}

// TLS 1.2 with a pre-shared key that the primary creates for this session
// and sends through the same management exchange as RDMA coordinates. Each
// stream authenticates as "<session>:<channel>", so a peer without the key
// cannot join, and a connection cannot be taken for the other stream.
const tlsOptions = { ciphers: "PSK-AES256-GCM-SHA384", minVersion: "TLSv1.2", maxVersion: "TLSv1.2" };
const MAGIC = Buffer.from("UKFABRIC");

function readExactly(socket, size, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`No route answer within ${timeoutMs} ms`)), timeoutMs);
    function finish(error, value) {
      clearTimeout(timer);
      socket.off("readable", tryRead).off("error", finish).off("end", ended).off("close", ended);
      signal?.removeEventListener("abort", aborted);
      error ? reject(error) : resolve(value);
    }
    function ended() { finish(new Error("Peer closed the stream during the route check")); }
    function aborted() { finish(signal.reason); }
    function tryRead() {
      const chunk = socket.read(size);
      if (chunk) finish(null, chunk);
    }
    socket.on("readable", tryRead).on("error", finish).on("end", ended).on("close", ended);
    signal?.addEventListener("abort", aborted, { once: true });
    if (signal?.aborted) aborted();
    else if (socket.destroyed) ended();
    else tryRead();
  });
}

// Prove each RDMA stream carries bytes end to end before any fabric state.
async function checkRoute(peer, timeoutMs) {
  const outcomes = await Promise.all(channels.map(async channel => {
    const socket = peer[channel];
    if (socket.wire) {
      if (!socket.wire.handshake(timeoutMs)) throw new Error(`No route answer on the direct paging queue within ${timeoutMs} ms`);
      return "ok";
    }
    const hello = Buffer.concat([MAGIC, randomBytes(8)]);
    socket.write(hello);
    const answer = await readExactly(socket, hello.length, timeoutMs);
    if (!answer.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("Unexpected bytes during the RDMA route check");
    socket.pause();
    return "ok";
  }).map(promise => promise.catch(error => error)));
  const [control, paging] = outcomes;
  const reason = outcomes.find(outcome => outcome !== "ok")?.message;
  return { control: control === "ok" ? control : "failed", paging: paging === "ok" ? paging : "failed", reason };
}

function routeOutcome(local, remote) {
  if (local === "failed" || remote === "failed") return "failed";
  return local === "ok" && remote === "ok" ? "ok" : "skipped";
}

// The native pager needs a kernel stream socket, so TLS paging is relayed
// through a socket in the owner-only run directory.
// A fault can suspend V8 inside Atomics.waitAsync with a process-wide lock held.
// The TLS event loop must still deliver the page that releases that fault.
const relaySource = `
process.on("disconnect", () => process.exit(0));
process.once("message", d => {
  const tls = require("node:tls"), net = require("node:net");
  let key = d.key, sent = 0, received = 0, secure, attempts = 0;
  function relay(socket) {
    secure = socket;
    secure.setNoDelay(true);
    const server = net.createServer(inner => {
      server.close();
      inner.on("data", chunk => { sent += chunk.length; });
      secure.on("data", chunk => { received += chunk.length; });
      inner.pipe(secure).pipe(inner);
      for (const end of [inner, secure]) end.on("error", () => { inner.destroy(); secure.destroy(); });
      secure.on("close", () => inner.destroy());
    });
    server.listen(d.path, () => process.send({ listening: true }));
  }
  function dial() {
    const socket = tls.connect({ ...d.tls, host: d.host, port: d.port, checkServerIdentity: () => undefined,
      pskCallback: () => ({ identity: key.identity, psk: Buffer.from(key.psk) }) });
    socket.once("secureConnect", () => { socket.removeAllListeners("error"); relay(socket); });
    // The listener may not have its key yet; it refuses until it does.
    socket.once("error", error => ++attempts < 50 ? setTimeout(dial, 100) : process.send({ error: error.message }));
  }
  if (d.mode === "connect") dial();
  else {
    const server = tls.createServer({ ...d.tls, pskCallback: (socket, identity) =>
      key && identity === key.identity && !secure ? Buffer.from(key.psk) : null }, socket => { server.close(); relay(socket); });
    server.on("tlsClientError", () => {});
    server.listen(0, d.address, () => process.send({ port: server.address().port }));
  }
  process.on("message", message => {
    if (message.key) { key = message.key; return; }
    secure?.end();
    process.send({ sent, received });
  });
});`;

// mode "connect": { host, port, key }. mode "listen": { address }, then setKey().
async function pagingRelay(directory, data) {
  const path = join(directory, "paging.tls");
  await rm(path, { force: true });
  const child = spawn(process.execPath, ["--input-type=commonjs", "-e", relaySource], {
    stdio: ["ignore", "ignore", "inherit", "ipc"], serialization: "advanced",
  });
  const replies = on(child, "message", { close: ["close"] });
  const closed = new Promise(resolve => child.once("close", resolve));
  const send = message => { if (child.connected) child.send(message, () => {}); };
  const next = async () => {
    const item = await replies.next();
    if (item.done) throw new Error(`TLS paging relay exited (${child.signalCode ?? child.exitCode})`);
    const [message] = item.value;
    if (message.error) throw new Error(`TLS paging stream: ${message.error}`);
    return message;
  };
  const dispose = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    await replies.return();
    await rm(path, { force: true });
  };
  send({ path, tls: tlsOptions, ...data });
  const relay = {
    port: undefined,
    setKey: key => send({ key }),
    // Resolves once the peer's connection is authenticated and relayed.
    async opened(signal) {
      await untilAbort(next(), signal);
      signal?.throwIfAborted();
      const local = connect(path);
      try {
        await once(local, "connect", { signal });
        await rm(path, { force: true });
        return local;
      } catch (error) {
        local.destroy();
        throw error;
      }
    },
    async close() {
      try {
        send({ close: true });
        return { channel: "paging", ...await next() };
      } finally { await dispose(); }
    },
    dispose,
  };
  try {
    if (data.mode === "listen") relay.port = (await next()).port;
    return relay;
  } catch (error) {
    await dispose();
    throw error;
  }
}

const sessionKeyFor = (session, psk, channel) => ({ identity: `${session}:${channel}`, psk: new Uint8Array(psk) });

function untilAbort(promise, signal) {
  if (!signal) return promise;
  const cancelled = Promise.withResolvers();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  return Promise.race([cancelled.promise, promise]).finally(() => signal.removeEventListener("abort", abort));
}

async function accepted(listener, signal) {
  try { return await untilAbort(listener.accepted, signal); }
  finally { listener.server.close(); }
}

async function openTls(role, { directory, session, psk, listener, pagingListener, peerEndpoint, signal }) {
  let control, paging, relay = pagingListener;
  const lost = new AbortController();
  const disconnected = () => lost.abort(new Error("TLS control disconnected before paging opened"));
  const opening = signal ? AbortSignal.any([signal, lost.signal]) : lost.signal;
  try {
    if (role === "secondary") {
      [control] = await accepted(listener, signal);
    } else {
      if (!peerEndpoint.pagingPort) throw new Error("The peer offered no TLS paging port");
      control = tlsConnect({ ...tlsOptions, host: peerEndpoint.host, port: peerEndpoint.port,
        pskCallback: () => ({ identity: `${session}:control`, psk }), checkServerIdentity: () => undefined });
      await once(control, "secureConnect", { signal });
    }
    control.on("close", disconnected).on("error", disconnected);
    if (control.destroyed) disconnected();
    relay ??= await pagingRelay(directory, { mode: "connect", host: peerEndpoint.host, port: peerEndpoint.pagingPort,
      key: sessionKeyFor(session, psk, "paging") });
    paging = await relay.opened(opening);
  } catch (error) {
    control?.destroy();
    // The negotiation owns its listener until this function returns.
    if (!pagingListener) await relay?.dispose();
    throw signal?.aborted ? signal.reason : error;
  } finally {
    control?.off("close", disconnected).off("error", disconnected);
  }
  control.setNoDelay(true);
  let closed;
  return {
    control, paging, kind: "tls",
    close() {
      control.destroy();
      paging.destroy();
      return closed ??= relay.close().then(receipt => [
        { channel: "control", sent: control.bytesWritten, received: control.bytesRead }, receipt,
      ]);
    },
  };
}

// Listens before the offer goes out and keeps the first authenticated
// connection for each stream, so no connection can arrive unobserved.
async function tlsServer(address, sessionKey, served = channels) {
  const byChannel = new Map();
  let resolve;
  const accepted = new Promise(done => { resolve = done; });
  const server = tlsCreateServer({ ...tlsOptions, pskCallback(socket, identity) {
    const [session, channel] = identity.split(":");
    const key = sessionKey();
    if (!key || session !== key.session || !served.includes(channel) || byChannel.has(channel)) return null;
    socket.fabricChannel = channel;
    return key.psk;
  } }, socket => {
    byChannel.set(socket.fabricChannel, socket);
    if (byChannel.size === served.length) resolve(served.map(channel => byChannel.get(channel)));
  });
  server.on("tlsClientError", () => {});
  server.listen(0, address);
  await once(server, "listening");
  return { server, accepted };
}

// Authenticated plain TCP for a link both hosts declare private. Each side
// proves the session key with HMAC-SHA256 over a fresh nonce, the session and
// the stream name. The bytes are not encrypted. The native pager then reads
// the kernel socket directly, without the TLS relay.
const proof = (psk, label, session, channel, nonce) =>
  createHmac("sha256", psk).update(`UKFABRIC-TCP ${label} ${session} ${channel} `).update(nonce).digest();

async function tcpServer(address, sessionKey, timeoutMs = 10_000) {
  const byChannel = new Map(), pending = new Set();
  let disposed = false;
  let resolve;
  const accepted = new Promise(done => { resolve = done; });
  const server = createServer(async socket => {
    if (disposed) { socket.destroy(); return; }
    pending.add(socket);
    socket.once("close", () => pending.delete(socket));
    socket.on("error", () => {});
    try {
      const nonce = randomBytes(32);
      socket.write(nonce);
      const claim = await readExactly(socket, 33, timeoutMs);
      const channel = channels[claim[0]];
      const key = sessionKey();
      if (!key || !channel || byChannel.has(channel) ||
          !timingSafeEqual(claim.subarray(1), proof(key.psk, "client", key.session, channel, nonce))) throw new Error("rejected");
      socket.write(proof(key.psk, "server", key.session, channel, nonce));
      socket.pause();
      socket.setNoDelay(true);
      byChannel.set(channel, socket);
      if (byChannel.size === channels.length) resolve(channels.map(name => byChannel.get(name)));
    } catch {
      socket.destroy();
    }
  });
  server.listen(0, address);
  await once(server, "listening");
  return { server, accepted,
    claim(sockets) { for (const socket of sockets) pending.delete(socket); },
    dispose() {
      disposed = true;
      if (server.listening) server.close();
      for (const socket of pending) socket.destroy();
    },
  };
}

async function openTcp(role, { session, psk, listener, peerEndpoint, timeoutMs = 10_000, signal }) {
  let sockets;
  if (role === "secondary") {
    sockets = await accepted(listener, signal);
    signal?.throwIfAborted();
    listener.claim(sockets);
  } else {
    const setup = new AbortController();
    const stop = signal ? AbortSignal.any([signal, setup.signal]) : setup.signal;
    stop.throwIfAborted();
    sockets = [];
    const abort = () => { for (const socket of sockets) socket.destroy(); };
    stop.addEventListener("abort", abort, { once: true });
    const opening = channels.map(async (channel, index) => {
      const socket = connect(peerEndpoint.port, peerEndpoint.host);
      sockets.push(socket);
      socket.on("error", () => {});
      await once(socket, "connect", { signal: stop });
      const nonce = await readExactly(socket, 32, timeoutMs, stop);
      socket.write(Buffer.concat([Buffer.of(index), proof(psk, "client", session, channel, nonce)]));
      const answer = await readExactly(socket, 32, timeoutMs, stop);
      if (!timingSafeEqual(answer, proof(psk, "server", session, channel, nonce))) {
        socket.destroy();
        throw new Error(`The TCP peer for ${channel} did not prove the session key`);
      }
      socket.pause();
      socket.setNoDelay(true);
      return socket;
    });
    try {
      await Promise.all(opening);
      stop.throwIfAborted();
    } catch (error) {
      setup.abort(error);
      await Promise.allSettled(opening);
      throw signal?.aborted ? signal.reason : error;
    } finally { stop.removeEventListener("abort", abort); }
  }
  const [control, paging] = sockets;
  return {
    control, paging, kind: "tcp",
    close: async () => {
      control.destroy();
      paging.destroy();
      return [{ channel: "control", sent: control.bytesWritten, received: control.bytesRead },
        { channel: "paging", sent: paging.bytesWritten, received: paging.bytesRead }];
    },
  };
}

/**
 * Choose a transport with the peer before any fabric state exists. RDMA is
 * used only when both hosts offer an active verbs port and both streams then
 * carry a route check. Otherwise both hosts fall back to TLS with a session
 * key. The result names the selected kind and why. Once streams are returned,
 * a failure ends the session as with any other transport.
 */
async function negotiate(role, transport, { base, signal, openRdma: rdmaOpener = openRdma, probeRdma: probe = probeRdma }) {
  const { exchange, directory } = transport;
  if (typeof exchange !== "function") throw new TypeError("Transport negotiation needs a management exchange");
  const local = transport.rdma === false ? { available: false, reason: "RDMA disabled by this host" }
    : await probe(transport, base);
  const offer = { version: 1,
    rdma: local.available ? { available: true, gid: local.gid, direct: transport.paging !== "bridge" && Boolean(local.direct) }
      : { available: false, reason: local.reason },
    privateLink: transport.encryption === "off" };
  let key, listener, tcpListener, pagingListener;
  try {
    if (role === "primary") {
      key = { session: randomUUID(), psk: randomBytes(32) };
      Object.assign(offer, { session: key.session, psk: key.psk.toString("base64") });
    } else {
      listener = await tlsServer(transport.address ?? "127.0.0.1", () => key, ["control"]);
      pagingListener = await pagingRelay(directory, { mode: "listen", address: transport.address ?? "127.0.0.1" });
      offer.tls = { host: transport.address ?? "127.0.0.1", port: listener.server.address().port, pagingPort: pagingListener.port };
      if (offer.privateLink) {
        tcpListener = await tcpServer(transport.address ?? "127.0.0.1", () => key);
        offer.tcp = { host: transport.address ?? "127.0.0.1", port: tcpListener.server.address().port };
      }
    }
    signal?.throwIfAborted();
    const peer = JSON.parse(await untilAbort(exchange("negotiate", JSON.stringify(offer)), signal));
    if (peer.version !== 1) throw new Error(`Peer speaks fabric negotiation version ${peer.version}`);
    if (role === "secondary") {
      if (typeof peer.session !== "string" || typeof peer.psk !== "string") throw new Error("Primary sent no session key");
      key = { session: peer.session, psk: Buffer.from(peer.psk, "base64") };
      if (key.psk.length !== 32) throw new Error("Primary sent a malformed session key");
    }
    const offers = { local: { ...offer, psk: undefined }, peer: { ...peer, psk: undefined } };
    const attempts = [];
    let reason;
    if (offer.rdma.available && peer.rdma.available) {
      let opened, route, selected = false;
      const attemptAbort = new AbortController();
      const attemptSignal = signal ? AbortSignal.any([signal, attemptAbort.signal]) : attemptAbort.signal;
      const paging = offer.rdma.direct && peer.rdma.direct ? "direct" : "bridge";
      const attempt = rdmaOpener({ ...transport, device: local.device ?? transport.device, port: local.port ?? transport.port,
        gidIndex: local.gidIndex ?? transport.gidIndex, paging }, { base, signal: attemptSignal });
      try {
        try {
          opened = await withTimeout(attempt, transport.rdmaTimeoutMs ?? 20_000, "RDMA setup");
          route = await checkRoute(opened, transport.routeTimeoutMs ?? 5_000);
        } catch (error) {
          route = { control: error.channel === "paging" ? "skipped" : "failed",
            paging: error.channel === "control" ? "skipped" : "failed", reason: error.message };
          attemptAbort.abort();
          if (!opened) attempt.then(late => late.close()).catch(() => {});
        }
        const remote = JSON.parse(await untilAbort(exchange("route", JSON.stringify({ ...route, ok: !route.reason })), signal));
        const control = routeOutcome(route.control, remote.control ?? (remote.ok ? "ok" : "failed"));
        const pagingRoute = routeOutcome(route.paging, remote.paging ?? (remote.ok ? "ok" : "failed"));
        selected = control === "ok" && pagingRoute === "ok";
        if (selected) {
          attempts.push({ kind: "rdma", control, paging: pagingRoute });
          return { ...opened, offers, attempts, reason: "Both hosts offered an active RDMA port and both streams answered the route check" +
            (opened.pagingPath === "direct" ? "; pages use the pager's own queue pair"
              : opened.pagingPath === "bridge" ? `; pages use the bridge (${offer.rdma.direct ? "the peer" : "this host"} has no direct pager transport)` : "") };
        }
        reason = `RDMA route failed (${route.reason ? `here: ${route.reason}` : `peer: ${remote.reason}`})`;
        attempts.push({ kind: "rdma", control, paging: pagingRoute, reason });
      } finally {
        if (!selected) await opened?.close();
      }
    } else {
      reason = [!offer.rdma.available && `this host: ${offer.rdma.reason}`, !peer.rdma.available && `peer: ${peer.rdma.reason}`]
        .filter(Boolean).join("; ");
      attempts.push({ kind: "rdma", control: "skipped", paging: "skipped", reason });
    }
    // Plain TCP only when both hosts declared the link private; TLS otherwise.
    if (offer.privateLink && peer.privateLink) {
      const peerEndpoint = role === "primary" ? peer.tcp : undefined;
      const opened = await openTcp(role, { session: key.session, psk: key.psk, listener: tcpListener, peerEndpoint, signal });
      attempts.push({ kind: "tcp", control: "ok", paging: "ok" });
      return { ...opened, reason: `${reason}; both hosts declared a private link, using authenticated TCP`, offers, attempts };
    }
    const peerEndpoint = role === "primary" ? peer.tls : undefined;
    pagingListener?.setKey(sessionKeyFor(key.session, key.psk, "paging"));
    const opened = await openTls(role, { directory, session: key.session, psk: key.psk, listener, pagingListener, peerEndpoint, signal });
    pagingListener = undefined;
    attempts.push({ kind: "tls", control: "ok", paging: "ok" });
    return { ...opened, reason: `${reason}; using TLS`, offers, attempts };
  } finally {
    if (listener?.server.listening) listener.server.close();
    // Unused when RDMA or authenticated TCP was chosen.
    await pagingListener?.dispose();
    tcpListener?.dispose();
  }
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} exceeded ${ms} ms`)), ms);
  })]).finally(() => clearTimeout(timer));
}

/**
 * Open the two fabric streams for one host.
 *   { kind: "auto", directory, exchange, address, ...rdma }  negotiate RDMA, else TLS
 *   { kind: "rdma", directory, device, port, gidIndex, peerAddress, exchange }
 *   { kind: "unix", directory }               secondary listens, primary connects
 *   { kind: "sockets", control, paging }      already connected streams
 * Returns { control, paging, kind, reason, close() }. close() resolves to
 * per-stream byte receipts.
 */
// openRdma and probeRdma replace the verbs path in tests.
export async function openPeer(role, transport, { base, signal, onListening, openRdma: rdmaOpener, probeRdma: probe } = {}) {
  if (transport?.kind === "sockets") {
    return { control: transport.control, paging: transport.paging, kind: "sockets", reason: "caller supplied the streams", close: async () => [] };
  }
  await privateDirectory(transport?.directory ?? "");
  if (transport.kind === "auto") return negotiate(role, transport, { base, signal, openRdma: rdmaOpener, probeRdma: probe });
  if (transport.kind === "unix") {
    const paths = channels.map(name => join(transport.directory, name));
    const [control, paging] = await openUnixPair(role, paths, signal, onListening);
    return { control, paging, kind: "unix", reason: "requested", close: async () => { control.destroy(); paging.destroy(); return []; } };
  }
  if (transport.kind === "rdma") return { ...await openRdma(transport, { base, signal }), reason: "requested" };
  throw new TypeError("Expected an auto, rdma, unix or sockets fabric transport");
}
