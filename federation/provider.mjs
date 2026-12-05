import { createHash } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { connect as tlsConnect, createServer as tlsCreateServer } from "node:tls";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readAsset } from "./fabric/assets.mjs";
import { rdma } from "./fabric/capabilities.mjs";
import { FabricUnavailableError } from "./fabric/errors.mjs";
import { discoverLinks } from "./fabric/links.mjs";
import { legacyPolicyStride } from "./fabric/placement.mjs";
import { directDefaults } from "./fabric/policy.mjs";
import { moduleIsMemory64 } from "#unkernel-core";
import { fabricMemoryShape, hasPlacementGlobals, kernelCpuLimit, kernelSupportsCpuOnline, residencyAbi } from "./fabric/kernel-info.mjs";
import { createComputeServer, serialize } from "./fabric/provider-http.mjs";
import * as machine from "./machine.mjs";

export { planPlacement, validateJob } from "./fabric/provider-http.mjs";

/**
 * @typedef {object} ProviderOptions
 * @property {string | URL} remote Manifest loaded by the host
 * @property {{ host: string, port: number }} [listen]
 * @property {string} [token] Bearer token required for serve()
 * @property {string[]} [allowOrigins]
 * @property {{ maxCpus?: number, maxMemoryMiB?: number, concurrency?: number, maxSeconds?: number }} [limits]
 * @property {{ key: string | Buffer, cert: string | Buffer }} [tls] PEM data
 * @property {string} [origin] Public HTTP(S) origin when it differs from the listen address
 * @property {string[]} [trustedPeers] HTTP(S) origins allowed to share a guest
 * @property {string} [peerKey] Shared base64-encoded PSK
 * @property {number} [coordinationPort] TLS-PSK listener port
 * @property {{ kind: "auto", address?: string, device?: string, port?: number, gidIndex?: number, rdma?: false, encryption?: "off" }} [transport]
 */

const peerTls = { ciphers: "PSK-AES256-GCM-SHA384", minVersion: "TLSv1.2", maxVersion: "TLSv1.2" };
const peerIdentity = "unkernel-fabric-peer";
const log = message => process.stderr.write(`[fabric-serve ${process.pid}] ${message}\n`);

async function secret(path, what) {
  const info = await stat(path);
  if (info.mode & 0o077) throw new Error(`${what} ${path} must be owner-only (chmod 600)`);
  return (await readFile(path, "utf8")).trim();
}

function revive(detail) {
  return Object.assign(new Error(detail.message), detail);
}

function jsonLines(stream, onMessage) {
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  lines.on("error", () => stream.destroy());
  lines.on("line", line => {
    if (!line.trim()) return;
    try { onMessage(JSON.parse(line)); }
    catch { stream.destroy(); }
  });
  return message => stream.write(`${JSON.stringify(message)}\n`);
}

function exchanger(send) {
  const arrived = new Map(), waiting = new Map();
  let failed;
  return {
    exchange(channel, coordinates) {
      if (failed) return Promise.reject(failed);
      send({ type: "exchange", channel, coordinates });
      if (arrived.has(channel)) { const value = arrived.get(channel); arrived.delete(channel); return Promise.resolve(value); }
      return new Promise((resolve, reject) => waiting.set(channel, { resolve, reject }));
    },
    receive({ channel, coordinates }) {
      if (waiting.has(channel)) { waiting.get(channel).resolve(coordinates); waiting.delete(channel); }
      else arrived.set(channel, coordinates);
    },
    fail(error) {
      failed ??= error;
      for (const { reject } of waiting.values()) reject(error);
      waiting.clear();
    },
  };
}

function transportFrom(values) {
  return { kind: "auto", ...(values["link-address"] && { address: values["link-address"] }),
    ...(values["rdma-device"] && { device: values["rdma-device"] }),
    ...(values["rdma-port"] && { port: Number(values["rdma-port"]) }),
    ...(values["rdma-gid"] && { gidIndex: Number(values["rdma-gid"]) }),
    ...(values.rdma === "off" && { rdma: false }),
    ...(values.encryption === "off" && { encryption: "off" }) };
}

function hostPort(value, what) {
  const at = value?.lastIndexOf(":");
  const port = Number(value?.slice(at + 1));
  if (!value || at < 1 || !/^\d+$/.test(value.slice(at + 1)) || port > 65535) throw new Error(`${what} must be host:port`);
  return { host: value.slice(0, at).replace(/^\[(.*)\]$/, "$1"), port };
}

function openPeerChannel({ host, port, key }, signal) {
  signal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  signal.throwIfAborted();
  const socket = tlsConnect({ ...peerTls, host, port, checkServerIdentity: () => undefined,
    pskCallback: () => ({ identity: peerIdentity, psk: Buffer.from(key, "base64") }) });
  return new Promise((resolve, reject) => {
    const abort = () => socket.destroy(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    socket.on("error", reject);
    socket.once("close", () => {
      signal.removeEventListener("abort", abort);
      reject(new Error("The peer closed the coordination channel before connecting"));
    });
    socket.once("secureConnect", () => {
      signal.removeEventListener("abort", abort);
      resolve(socket);
    });
  });
}

function pairedTransport(link, peerAddress, transport, address) {
  return {
    kind: "auto", address: link?.address ?? address,
    ...(link?.kind === "rdma"
      ? { device: link.device, port: link.port, gidIndex: link.gidIndex, peerAddress }
      : { rdma: false }),
    ...(link && transport.encryption === "off" && { encryption: "off" }),
  };
}

function summarize(capabilities) {
  return Object.fromEntries(Object.entries(capabilities).map(([name, value]) =>
    [name, value && typeof value === "object" && "available" in value
      ? (value.available ? { available: true } : { available: false, reason: value.reason }) : value]));
}

async function session() {
  const controller = new AbortController();
  // A peer can send coordinates before this process starts negotiating.
  const ipcExchange = exchanger(message => process.send(message));
  const exchanges = new Set(), channels = new Set();
  let cancelled, peerError, manageMember;
  const joining = new Set();
  controller.signal.addEventListener("abort", () => {
    ipcExchange.fail(controller.signal.reason);
    for (const exchange of exchanges) exchange.fail(controller.signal.reason);
  }, { once: true });
  const start = await new Promise(resolve => process.on("message", message => {
    if (message.type === "start") resolve(message);
    else if (message.type === "cancel") controller.abort(cancelled = new DOMException(message.reason ?? "Cancelled", "AbortError"));
    else if (message.type === "exchange") ipcExchange.receive(message);
    else if (message.type === "add-member") {
      const operation = Promise.resolve().then(() => {
        if (!manageMember) throw new Error("Guest is not accepting members");
        return manageMember(message.slot, message.peer);
      }).then(member => process.send({ type: "member", slot: message.slot, member }),
        error => process.send({ type: "member", slot: message.slot, error: { ...serialize(error),
          ...(error.memberActive && { memberActive: true, member: error.member }) } }));
      joining.add(operation);
      operation.finally(() => joining.delete(operation)).catch(() => {});
    }
  }));
  let directory;
  const { role, job, config } = start;
  try {
    controller.signal.throwIfAborted();
    directory = await mkdtemp(join(tmpdir(), "uk-job-"));
    if (role === "secondary") {
      const result = await machine.join({ signal: controller.signal, fabric: { transport: { ...config.transport, directory, exchange: ipcExchange.exchange },
        policy: job.policy, directRdmaDefaults: job.directRdmaDefaults, maxMemoryMiB: config.maxMemoryMiB, log } });
      process.send({ type: "joined", result: { transport: result.transport, stats: result.stats, receipts: result.receipts } });
    } else {
      const input = job.input?.base64 !== undefined ? Buffer.from(job.input.base64, "base64") : job.input;
      const options = { cpus: job.cpus, memoryMiB: job.memoryMiB, input, env: job.env, cwd: job.cwd, user: job.user,
        signal: controller.signal, onEvent: event => process.send({ type: "event", event }) };
      if (job.hosts > 1) {
        const active = () => true;
        const connectMember = async (peer, failure) => {
          const channel = await openPeerChannel(peer, controller.signal);
          channels.add(channel);
          const exchange = exchanger(message => send(message));
          exchanges.add(exchange);
          const send = jsonLines(channel, message => {
            if (message.type === "exchange") exchange.receive(message);
            if (message.type === "error") {
              const error = Object.assign(new Error(`Peer ${peer.host} failed: ${message.error.message}`),
                { name: "PeerFailed", peer: message.error });
              exchange.fail(error);
              if (failure(error)) { peerError = error; controller.abort(error); }
            }
          });
          channel.once("close", () => {
            exchange.fail(new Error("The peer closed the coordination channel"));
            channels.delete(channel);
            exchanges.delete(exchange);
          });
          send({ type: "join", lease: peer.lease, compression: job.policy?.compression, directRdmaDefaults: job.directRdmaDefaults, link: peer.pair?.peer, peerAddress: peer.pair?.local.address });
          return { channel, member: { cpus: peer.cpus, transport: { ...peer.transport, exchange: exchange.exchange } } };
        };
        const members = [];
        for (const peer of config.peers) members.push((await connectMember(peer, active)).member);
        if (job.reserve?.length) options.onVm = vm => {
          manageMember = async (slot, peer) => {
            if (!peer) return vm.fabric.onlineLeaf(slot);
            const preparing = new AbortController();
            let started = false;
            const { member, channel } = await connectMember(peer, error => {
              preparing.abort(error);
              return started;
            });
            try {
              const receipt = await vm.fabric.addLeaf({ slot, transport: member.transport,
                signal: AbortSignal.any([controller.signal, preparing.signal]) });
              started = true;
              return receipt;
            } catch (error) {
              started = error.memberActive === true;
              if (!started) channel.destroy();
              throw error;
            }
          };
          return async () => {
            manageMember = undefined;
            process.send({ type: "membership-closed" });
            await Promise.allSettled([...joining]);
          };
        };
        options.fabric = { primaryCpus: job.primaryCpus, directRdmaDefaults: job.directRdmaDefaults, bootTimeoutMs: config.bootTimeoutMs,
          modelPath: job.policy?.ownership === "logistic" ? config.modelPath : undefined, policy: job.policy ?? {}, log,
          ...(job.reserve ? { reserve: job.reserve, members } : members.length === 1 ? { transport: { ...members[0].transport, directory } } : { members }) };
      }
      const result = await machine.run(job.command, job.args, options);
      process.send({ type: "result", result });
    }
  } catch (error) {
    // Report this host's own first failure. A peer that failed only because
    // this host gave up is context, not the cause; a cancellation wins.
    const own = cancelled ?? (error === peerError || (peerError && error?.name === "AbortError") ? peerError : error);
    process.send({ type: "error", error: { ...serialize(own), ...(peerError && own !== peerError && { peer: peerError.peer }) } });
  } finally {
    for (const channel of channels) channel.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
  process.exit(0);
}

// The native pager exits 75 on peer loss. Keep that exit local to the job.
function spawnSession(entry, remote, start, { signal, onEvent = () => {}, onMessage = () => {} } = {}) {
  const child = fork(entry, ["session"], {
    stdio: ["ignore", "inherit", "inherit", "ipc"], serialization: "advanced",
    env: { ...process.env, UNKERNEL_PROVIDER_REMOTE: String(remote) },
  });
  let outcome, killTimer;
  child.on("message", message => {
    if (message.type === "event") onEvent(message.event);
    else if (message.type === "result" || message.type === "joined") outcome = { result: message.result };
    else if (message.type === "error") outcome = { error: revive(message.error) };
    else onMessage(message);
  });
  const cancel = () => {
    if (child.exitCode !== null || child.signalCode || !child.connected) return;
    child.send({ type: "cancel", reason: String(signal.reason?.message ?? signal.reason ?? "Cancelled") }, () => {});
    killTimer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  child.send(start);
  if (signal?.aborted) cancel();
  const done = once(child, "exit").then(([code, killed]) => {
    clearTimeout(killTimer);
    signal?.removeEventListener("abort", cancel);
    if (outcome?.result) return outcome.result;
    if (outcome?.error) throw outcome.error;
    if (code === 75) {
      throw Object.assign(new Error("The fabric peer was lost; the guest stopped (fail-stop)"), { name: "PeerLost", code: 75 });
    }
    if (signal?.aborted) throw signal.reason;
    throw Object.assign(new Error(`The job process ended (${killed ?? `exit ${code}`}) without a result`), { name: "SessionCrashed", code });
  });
  return { child, done };
}

async function startListening(server, { host, port }) {
  server.listen(port, host);
  await once(server, "listening");
  return { server, address: server.address(), close: () => server[Symbol.asyncDispose]() };
}

/** @param {ProviderOptions} options */
export function serve(options) {
  return startProvider(options, process.argv[1]);
}

async function startProvider({ remote, listen = { host: "127.0.0.1", port: 7700 }, token, allowOrigins,
  limits = {}, tls, origin, trustedPeers, peerKey, coordinationPort, modelPath, transport = { kind: "auto" } }, entry) {
  const key = peerKey && Buffer.from(peerKey, "base64");
  if (peerKey && key.length < 32) throw new Error("The peer key must be at least 32 random bytes, base64-encoded");
  if (coordinationPort !== undefined && (!Number.isInteger(coordinationPort) || coordinationPort < 0 || coordinationPort > 65535)) {
    throw new RangeError("--coordination-port must be a port number");
  }

  const base = URL.canParse(remote) ? remote : pathToFileURL(remote);
  const links = () => discoverLinks({ transport, probeRdma: link => rdma(link, base) });
  const preferred = (await links()).find(link => link.kind === "rdma");
  const [local, bytes] = await Promise.all([machine.capabilities({ rdma: preferred ?? transport, base }), readAsset("unkernel.wasm", base)]);
  const cpuLimit = kernelCpuLimit(bytes);
  const module = await WebAssembly.compile(bytes);
  const globals = new Set(WebAssembly.Module.exports(module).filter(e => e.kind === "global").map(e => e.name));
  const newLayout = globals.has("kw_fabric_layout");
  const width = newLayout ? 256 : legacyPolicyStride;
  const memoryShape = fabricMemoryShape(module);
  const wasm32 = !moduleIsMemory64(module);
  const groupPlacement = hasPlacementGlobals(globals);
  const abi = residencyAbi(globals, !wasm32);
  const kernel = { digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, cpuLimit,
    ...(memoryShape && { memoryShape }),
    ...(wasm32 && newLayout && memoryShape && kernelSupportsCpuOnline(module) && { cpuHotplug: true }),
    ...(cpuLimit >= 2 && abi === "pair64" && { maxResidencyMembers: 2, memory64Residency: true }),
    ...(wasm32 && cpuLimit >= 2 && (abi === "pair32" || groupPlacement) && { maxResidencyMembers: Math.min(groupPlacement ? width : 2, cpuLimit) }),
    ...(width >= 2 && cpuLimit >= 2 && groupPlacement && wasm32 &&
      { learnedPlacement: true, ...(newLayout && globals.has("kw_fabric_shadow_abi") && { shadowPlacement: true }), maxPlacementMembers: Math.min(width, cpuLimit) }) };
  const maxCpus = Math.min(limits.maxCpus ?? cpuLimit, cpuLimit);
  const canBank = local.sharedMemory64LimitMiB >= 16384 && (!wasm32 || __UNKERNEL_BANKED_IMAGE__ !== null);
  const maxMemoryMiB = Math.min(limits.maxMemoryMiB ?? 2048, local.memoryMiB, canBank ? Infinity : local.sharedMemory64LimitMiB);
  const host = hostname();
  let endpoint;
  const sessionPeer = peer => ({ ...peer, ...peer.coordination, key: peerKey,
    transport: pairedTransport(peer.pair?.local, peer.pair?.peer.address, transport) });
  const server = createComputeServer({
    token, log, allowOrigins, tls, origin, trustedPeers, peerKey: key, learn: Boolean(modelPath), coordination: () => endpoint,
    host: { name: host, platform: local.host, cores: local.cores, kernel, capabilities: local, links },
    limits: { oneHostCpus: Math.min(local.cores, maxCpus), hostCores: local.cores, kernelCpuLimit: cpuLimit, hostName: host,
      maxCpus, maxMemoryMiB, concurrency: limits.concurrency ?? 1, maxSeconds: limits.maxSeconds ?? 3600,
      hosts: trustedPeers?.length && (local.coherentPaging ?? local.userfaultfd).available ? Math.min(maxCpus, 1 + trustedPeers.length) : 1 },
    capabilities: async () => ({ provider: { name: "unkernel-fabric", remote }, host, platform: local.host,
      capabilities: { ...summarize(local), rdma: (await links()).some(link => link.kind === "rdma")
        ? { available: true } : { available: false, reason: "no usable RoCE v2 link" } }, transport }),
    startJob: (job, { signal, onEvent, peers, registerMembership }) => {
      const pending = new Map();
      const manage = (slot, peer) => new Promise((resolve, reject) => {
        pending.set(slot, { resolve, reject });
        child.send({ type: "add-member", slot, ...(peer && { peer: sessionPeer(peer) }) }, error => {
          if (error) { pending.delete(slot); reject(error); }
        });
      });
      const { child, done } = spawnSession(entry, remote,
        { type: "start", role: "primary", job, config: { modelPath,
          bootTimeoutMs: (limits.maxSeconds ?? 3600) * 1000, peers: peers.map(sessionPeer) } }, {
          signal, onEvent(event) {
            if (event.type === "booted") registerMembership?.(manage);
            if (event.type === "stop") registerMembership?.(undefined);
            onEvent(event);
          }, onMessage(message) {
            if (message.type === "membership-closed") registerMembership?.(undefined);
            if (message.type !== "member") return;
            const waiter = pending.get(message.slot);
            pending.delete(message.slot);
            if (message.error) waiter?.reject(revive(message.error));
            else waiter?.resolve(message.member);
          },
        });
      return done.finally(() => {
        registerMembership?.(undefined);
        for (const waiter of pending.values()) waiter.reject(new Error("The guest session ended"));
        pending.clear();
      });
    },
  });
  const listening = await startListening(server, listen);
  const { address } = listening;
  let coordinator;
  try {
    if (key) {
      coordinator = await startCoordination({ host: listen.host, port: coordinationPort ?? address.port + 10,
        key, remote, entry, transport, server });
      endpoint = { host: origin ? new URL(origin).hostname.replace(/^\[(.*)\]$/, "$1") : address.address, port: coordinator.address.port };
    }
  } catch (error) {
    await listening.close();
    throw error;
  }
  log(`execution provider on ${tls ? "https" : "http"}://${address.address}:${address.port} (remote ${remote})`);
  if (!tls && !["127.0.0.1", "::1", "localhost"].includes(listen.host)) {
    log("warning: plaintext HTTP on a non-loopback address; use --tls-key/--tls-cert outside a trusted network");
  }
  return { ...listening, async close() {
    server.cancelJobs();
    await Promise.all([coordinator?.close(), listening.close()]);
  } };
}

async function startCoordination({ host, port, key, remote, entry, transport, server }) {
  const sockets = new Set();
  const listener = tlsCreateServer({ ...peerTls, handshakeTimeout: 10_000,
    pskCallback: (socket, identity) => identity === peerIdentity ? key : null }, socket => {
    let started, joined;
    socket.on("error", () => {});
    const send = jsonLines(socket, message => {
      if (!joined && message.type === "join") {
        joined = server.joinLease(message.lease);
        if (!joined) {
          send({ type: "error", error: { name: "LeaseUnavailable", message: "The lease is missing, expired or already joined" } });
          socket.end();
          return;
        }
        const link = message.link && joined.links.find(candidate => ["kind", "address", "device", "port", "gidIndex"]
          .every(field => candidate[field] === message.link[field]));
        const address = link?.address ?? socket.localAddress;
        if (!address || /^(?:::ffff:)?127\.|^::1$/.test(address) ||
            (message.link && (!link || !isIPv4(message.peerAddress)))) {
          joined.finish();
          send({ type: "error", error: serialize(new FabricUnavailableError("link", "the secondary needs a usable non-loopback address")) });
          socket.end();
          return;
        }
        const config = { transport: pairedTransport(link, message.peerAddress, transport, address),
          maxMemoryMiB: joined.grant.memoryMiB };
        try {
          const defaults = joined.poolDefaults && message.directRdmaDefaults;
          const mode = directDefaults(defaults)?.mode;
          const accepted = mode === "hold" || (mode === "residency" && joined.maxResidencyMembers >= 2);
          started = spawnSession(entry, remote, { type: "start", role: "secondary", job: {
            ...(accepted && { directRdmaDefaults: defaults }), policy: { ...joined.policy,
            ...(joined.lz4 && message.compression === "lz4" && { compression: "lz4" }) } }, config },
            { signal: joined.signal, onMessage: relayed => relayed.type === "exchange" && send(relayed) });
        } catch (error) {
          joined.finish();
          throw error;
        }
        log(`joined lease ${joined.lease} for ${socket.remoteAddress}`);
        started.done.then(result => send({ type: "done", result }),
          error => send({ type: "error", error: serialize(error) }))
          .finally(() => { joined.finish(); socket.end(); });
      } else if (message.type === "exchange") {
        if (started?.child.connected) started.child.send(message, () => {});
      }
    });
    socket.on("close", () => { if (started) joined.cancel(); });
  });
  listener.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const listening = await startListening(listener, { host, port });
  return { ...listening, close() {
    for (const socket of sockets) socket.destroy();
    return listening.close();
  } };
}

export async function main(argv, { remote, entry }) {
  const [mode = "serve", ...rest] = argv;
  if (mode === "session") return session();

  const { values } = parseArgs({ args: rest, options: {
    remote: { type: "string" }, listen: { type: "string" }, "token-file": { type: "string" },
    "allow-origin": { type: "string", multiple: true }, "max-cpus": { type: "string" }, "max-memory-mib": { type: "string" },
    concurrency: { type: "string" }, "max-seconds": { type: "string" }, "tls-key": { type: "string" }, "tls-cert": { type: "string" },
    origin: { type: "string" }, "trust-peer": { type: "string", multiple: true }, "coordination-port": { type: "string" },
    "model-path": { type: "string" }, "peer-key-file": { type: "string" }, "link-address": { type: "string" },
    "rdma-device": { type: "string" }, "rdma-port": { type: "string" }, "rdma-gid": { type: "string" },
    rdma: { type: "string" }, encryption: { type: "string" } } });
  const transport = transportFrom(values);
  const numeric = name => values[name] === undefined ? undefined : Number(values[name]);
  const limits = { maxCpus: numeric("max-cpus"), maxMemoryMiB: numeric("max-memory-mib"),
    concurrency: numeric("concurrency"), maxSeconds: numeric("max-seconds") };
  if (mode !== "serve") throw new Error(`Unknown mode ${mode}; expected serve`);
  const token = await secret(values["token-file"] ?? "", "Token file");
  const peerKey = values["peer-key-file"] && await secret(values["peer-key-file"], "Peer key file");
  const tls = values["tls-key"] && { key: await readFile(values["tls-key"]), cert: await readFile(values["tls-cert"]) };
  const listen = hostPort(values.listen ?? "127.0.0.1:7700", "--listen");
  const { address, close } = await startProvider({ remote, listen, token, allowOrigins: values["allow-origin"], tls, transport, limits,
    origin: values.origin, trustedPeers: values["trust-peer"], peerKey, modelPath: values["model-path"], coordinationPort: numeric("coordination-port") }, entry);
  const shutdown = () => {
    process.off("SIGTERM", shutdown);
    process.off("SIGINT", shutdown);
    close().catch(error => { log(error.message); process.exitCode = 1; });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  process.stdout.write(`LISTENING ${JSON.stringify({ host: address.address, port: address.port })}\n`);
}
