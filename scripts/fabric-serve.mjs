#!/usr/bin/env node
// An execution provider for the federated machine. It loads
// unkernel_remote/machine through the standard Module Federation runtime and
// runs each accepted job in its own process, so cancellation, a crash or a
// lost fabric peer (the pager exits 75) end that job and release its guest
// without taking the service down.
//
//   node scripts/fabric-serve.mjs serve --remote <mf-manifest.json|URL> --token-file <file>
//        [--listen 127.0.0.1:7700] [--allow-origin <origin>]... [--max-cpus <cores>] [--max-memory-mib 2048]
//        [--concurrency 1] [--max-seconds 3600] [--tls-key <pem> --tls-cert <pem>]
//        [--peer <host:port> --peer-key-file <file>]       two-host jobs with a peer daemon
//        [--link-address <ip>] [--rdma-device <dev> --rdma-port 1 --rdma-gid 5] [--rdma off] [--encryption off]
//   node scripts/fabric-serve.mjs peer --remote <...> --listen <host:port> --peer-key-file <file>
//        [--max-memory-mib 2048] [--link-address <ip>] [--rdma-...]
//
// The token and peer key files must be owner-only. The peer channel is TLS-PSK
// and carries only transport negotiation; guest pages move over the transport
// the two hosts negotiate (RDMA when both offer a working port, else TLS).
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { connect as tlsConnect, createServer as tlsCreateServer } from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createInstance } from "@module-federation/enhanced/runtime";
import { createComputeServer, serialize } from "../federation/compute-server.mjs";
import { kernelCpuLimit } from "../federation/fabric/kernel-info.mjs";
import { nodeRemotes } from "../federation/node.mjs";

const peerTls = { ciphers: "PSK-AES256-GCM-SHA384", minVersion: "TLSv1.2", maxVersion: "TLSv1.2" };
const peerIdentity = "unkernel-fabric-peer";
const script = fileURLToPath(import.meta.url);
const log = message => process.stderr.write(`[fabric-serve ${process.pid}] ${message}\n`);

async function loadMachine(remote) {
  const entry = URL.canParse(remote) ? remote : pathToFileURL(resolve(remote)).href;
  const federation = createInstance({ name: "fabric_provider", plugins: [nodeRemotes()],
    remotes: [{ name: "unkernel_remote", entry, type: "script" }] });
  return federation.loadRemote("unkernel_remote/machine");
}

// The CPU limit of the kernel the remote ships, so plans never promise more
// vCPUs than Linux will bring up.
async function remoteKernelCpuLimit(remote) {
  const url = new URL("unkernel.wasm", URL.canParse(remote) ? remote : pathToFileURL(resolve(remote)));
  const bytes = url.protocol === "file:" ? await readFile(url) : new Uint8Array(await (await fetch(url)).arrayBuffer());
  return kernelCpuLimit(bytes);
}

async function secret(path, what) {
  const info = await stat(path);
  if (info.mode & 0o077) throw new Error(`${what} ${path} must be owner-only (chmod 600)`);
  return (await readFile(path, "utf8")).trim();
}

function revive(detail) {
  return Object.assign(new Error(detail.message), detail);
}

// JSON lines over a stream: returns send(); calls onMessage for each line.
function jsonLines(stream, onMessage) {
  createInterface({ input: stream, crlfDelay: Infinity }).on("line", line => {
    if (line.trim()) onMessage(JSON.parse(line));
  });
  return message => stream.write(`${JSON.stringify(message)}\n`);
}

// The negotiation exchange: exchange(channel, coordinates) sends ours and
// resolves to the peer's; receive() feeds the peer's as they arrive.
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
  if (!value || at < 1) throw new Error(`${what} must be host:port`);
  return { host: value.slice(0, at), port: Number(value.slice(at + 1)) };
}

function openPeerChannel({ host, port, key }) {
  const socket = tlsConnect({ ...peerTls, host, port, checkServerIdentity: () => undefined,
    pskCallback: () => ({ identity: peerIdentity, psk: Buffer.from(key, "base64") }) });
  return new Promise((resolve, reject) => {
    socket.once("secureConnect", () => resolve(socket));
    socket.once("error", reject);
  });
}

function summarize(capabilities) {
  return Object.fromEntries(Object.entries(capabilities).map(([name, value]) =>
    [name, value && typeof value === "object" && "available" in value
      ? (value.available ? { available: true } : { available: false, reason: value.reason }) : value]));
}

// ---------------------------------------------------------------- session
// One job in its own process. The parent sends { type: "start", role, job, config }.
async function session() {
  const controller = new AbortController();
  // Coordinates from the peer daemon may arrive before the remote has loaded.
  const ipcExchange = exchanger(message => process.send(message));
  let peerExchange, cancelled, peerError;
  const start = await new Promise(resolve => process.on("message", message => {
    if (message.type === "start") resolve(message);
    else if (message.type === "cancel") controller.abort(cancelled = new DOMException(message.reason ?? "Cancelled", "AbortError"));
    else if (message.type === "exchange") ipcExchange.receive(message);
  }));
  let directory;
  const { role, job, config } = start;
  try {
    const machine = await loadMachine(config.remote);
    directory = await mkdtemp(join(tmpdir(), "uk-job-"));
    if (role === "secondary") {
      const result = await machine.join({ signal: controller.signal, fabric: { transport: { ...config.transport, directory, exchange: ipcExchange.exchange },
        policy: job.policy, maxMemoryMiB: config.maxMemoryMiB, log } });
      process.send({ type: "joined", result: { transport: result.transport, stats: result.stats, receipts: result.receipts } });
    } else {
      const input = job.input?.base64 !== undefined ? Buffer.from(job.input.base64, "base64") : job.input;
      const options = { cpus: job.cpus, memoryMiB: job.memoryMiB, input, env: job.env, cwd: job.cwd, user: job.user,
        signal: controller.signal, onEvent: event => process.send({ type: "event", event }) };
      let channel;
      if (job.hosts === 2) {
        channel = await openPeerChannel(config.peer);
        peerExchange = exchanger(message => send(message));
        const send = jsonLines(channel, message => {
          if (message.type === "exchange") peerExchange.receive(message);
          if (message.type === "error") {
            peerError = Object.assign(new Error(`The peer host failed: ${message.error.message}`), { name: "PeerFailed", peer: message.error });
            peerExchange.fail(peerError);
            controller.abort(peerError);
          }
        });
        channel.on("close", () => peerExchange.fail(new Error("The peer daemon closed the coordination channel")));
        send({ type: "join", policy: job.policy ?? {} });
        options.fabric = { transport: { ...config.transport, directory, exchange: peerExchange.exchange },
          policy: job.policy ?? {}, log };
      }
      const result = await machine.run(job.command, job.args, options);
      channel?.end();
      process.send({ type: "result", result });
    }
  } catch (error) {
    // Report this host's own first failure. A peer that failed only because
    // this host gave up is context, not the cause; a cancellation wins.
    const own = cancelled ?? (error === peerError || (peerError && error?.name === "AbortError") ? peerError : error);
    process.send({ type: "error", error: { ...serialize(own), ...(peerError && own !== peerError && { peer: peerError.peer }) } });
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
  process.exit(0);
}

// Run one job in a child process; resolve after the child has exited.
function spawnSession(start, { signal, onEvent = () => {}, onMessage = () => {} } = {}) {
  const child = fork(script, ["session"], { stdio: ["ignore", "inherit", "inherit", "ipc"], serialization: "advanced" });
  let outcome, killTimer;
  child.on("message", message => {
    if (message.type === "event") onEvent(message.event);
    else if (message.type === "result" || message.type === "joined") outcome = { result: message.result };
    else if (message.type === "error") outcome = { error: revive(message.error) };
    else onMessage(message);
  });
  const cancel = () => {
    if (child.exitCode !== null || child.signalCode) return;
    child.send({ type: "cancel", reason: String(signal.reason?.message ?? signal.reason ?? "Cancelled") });
    killTimer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  child.send(start);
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

// ---------------------------------------------------------------- serve
async function serve(values) {
  const remote = values.remote ?? "dist/node/mf-manifest.json";
  const token = await secret(values["token-file"] ?? "", "Token file");
  const transport = transportFrom(values);
  const peer = values.peer && { ...hostPort(values.peer, "--peer"), key: await secret(values["peer-key-file"] ?? "", "Peer key file") };
  const config = { remote, transport, peer };
  const machine = await loadMachine(remote);
  const local = summarize(await machine.capabilities({ rdma: transport }));

  async function peerStatus() {
    if (!peer) return { configured: false, reason: "no --peer configured" };
    try {
      const channel = await Promise.race([openPeerChannel(peer),
        new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), 3000))]);
      const reply = new Promise(resolve => jsonLines(channel, resolve));
      channel.write(`${JSON.stringify({ type: "hello" })}\n`);
      const hello = await Promise.race([reply, new Promise((_, reject) => setTimeout(() => reject(new Error("no hello")), 3000))]);
      channel.end();
      return { configured: true, reachable: true, address: `${peer.host}:${peer.port}`, host: hello.host, busy: hello.busy, capabilities: hello.capabilities };
    } catch (error) {
      return { configured: true, reachable: false, address: `${peer.host}:${peer.port}`, reason: error.message };
    }
  }

  const twoHost = peer && local.userfaultfd?.available;
  const kernelLimit = await remoteKernelCpuLimit(remote);
  const server = createComputeServer({
    token, log,
    allowOrigins: values["allow-origin"] ?? [],
    tls: values["tls-key"] && { key: await readFile(values["tls-key"]), cert: await readFile(values["tls-cert"]) },
    // One host whenever the guest fits; the default ceiling is every core the
    // job could reach (this host's, plus the peer's when one is configured).
    limits: { oneHostCpus: Math.min(local.cores, kernelLimit), hostCores: local.cores, kernelCpuLimit: kernelLimit, hostName: hostname(),
      maxCpus: Number(values["max-cpus"] ?? Math.min(kernelLimit, local.cores * (twoHost ? 2 : 1))), maxMemoryMiB: Number(values["max-memory-mib"] ?? 2048),
      concurrency: Number(values.concurrency ?? 1), maxSeconds: Number(values["max-seconds"] ?? 3600),
      hosts: twoHost ? 2 : 1,
      ...(!twoHost && { peerReason: !peer ? "this provider has no --peer configured" : `this host lacks userfaultfd: ${local.userfaultfd?.reason}` }) },
    capabilities: async () => ({ provider: { name: "unkernel-fabric", remote }, host: hostname(), platform: local.host,
      capabilities: local, transport, peer: await peerStatus() }),
    startJob: (job, { signal, onEvent }) => spawnSession({ type: "start", role: "primary", job, config }, { signal, onEvent }).done,
  });
  const { host, port } = hostPort(values.listen ?? "127.0.0.1:7700", "--listen");
  server.listen(port, host);
  await once(server, "listening");
  const address = server.address();
  log(`execution provider on ${values["tls-key"] ? "https" : "http"}://${address.address}:${address.port} (remote ${remote}, two-host ${twoHost ? "on" : "off"})`);
  if (!values["tls-key"] && !["127.0.0.1", "::1", "localhost"].includes(host)) {
    log("warning: plaintext HTTP on a non-loopback address; use --tls-key/--tls-cert outside a trusted network");
  }
  process.stdout.write(`LISTENING ${JSON.stringify({ host: address.address, port: address.port })}\n`);
}

// ---------------------------------------------------------------- peer
async function peerDaemon(values) {
  const remote = values.remote ?? "dist/node/mf-manifest.json";
  const key = Buffer.from(await secret(values["peer-key-file"] ?? "", "Peer key file"), "base64");
  if (key.length < 32) throw new Error("The peer key must be at least 32 random bytes, base64-encoded");
  const transport = transportFrom(values);
  const config = { remote, transport, maxMemoryMiB: Number(values["max-memory-mib"] ?? 2048) };
  const machine = await loadMachine(remote);
  const local = summarize(await machine.capabilities({ rdma: transport }));
  let current;
  const server = tlsCreateServer({ ...peerTls, pskCallback: (socket, identity) => identity === peerIdentity ? key : null }, socket => {
    socket.on("error", () => {});
    let sessionStarted = false;
    const send = jsonLines(socket, message => {
      if (message.type === "hello") {
        send({ type: "hello", host: hostname(), busy: Boolean(current), capabilities: local });
        socket.end();
      } else if (message.type === "join" && !sessionStarted) {
        sessionStarted = true;
        if (current) { send({ type: "error", error: { name: "Busy", message: "The peer is serving another guest" } }); socket.end(); return; }
        const controller = new AbortController();
        const started = spawnSession({ type: "start", role: "secondary", job: { policy: message.policy }, config },
          { signal: controller.signal, onMessage: relayed => relayed.type === "exchange" && send(relayed) });
        current = started;
        log(`joined a guest for ${socket.remoteAddress}`);
        started.done.then(result => { send({ type: "done", result }); log("guest released"); },
          error => { send({ type: "error", error: serialize(error) }); log(`session ended: ${error.message}`); })
          .finally(() => { current = undefined; socket.end(); });
        // A primary that vanishes before the fabric forms leaves nothing to serve.
        socket.on("close", () => setTimeout(() => controller.abort(new Error("The primary closed the coordination channel")), 30_000).unref());
      } else if (message.type === "exchange") {
        current?.child.send(message);
      }
    });
  });
  const { host, port } = hostPort(values.listen, "--listen");
  server.listen(port, host);
  await once(server, "listening");
  log(`peer daemon on ${host}:${server.address().port} (remote ${remote})`);
  process.stdout.write(`LISTENING ${JSON.stringify({ host, port: server.address().port })}\n`);
}

const [mode = "serve", ...rest] = process.argv.slice(2);
if (mode === "session") await session();
else {
  const { values } = parseArgs({ args: rest, options: {
    remote: { type: "string" }, listen: { type: "string" }, "token-file": { type: "string" },
    "allow-origin": { type: "string", multiple: true }, "max-cpus": { type: "string" }, "max-memory-mib": { type: "string" },
    concurrency: { type: "string" }, "max-seconds": { type: "string" }, "tls-key": { type: "string" }, "tls-cert": { type: "string" },
    peer: { type: "string" }, "peer-key-file": { type: "string" }, "link-address": { type: "string" },
    "rdma-device": { type: "string" }, "rdma-port": { type: "string" }, "rdma-gid": { type: "string" },
    rdma: { type: "string" }, encryption: { type: "string" } } });
  if (mode === "serve") await serve(values);
  else if (mode === "peer") await peerDaemon(values);
  else throw new Error(`Unknown mode ${mode}; expected serve or peer`);
}
