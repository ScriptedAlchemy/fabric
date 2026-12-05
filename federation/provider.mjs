import { createHash } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { availableParallelism, hostname, totalmem } from "node:os";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { moduleIsMemory64 } from "#unkernel-core";
import { readAsset } from "./fabric/assets.mjs";
import { sharedMemory64LimitMiB } from "./fabric/capabilities.mjs";
import { hardwareModel } from "./fabric/hardware-model.mjs";
import { kernelCpuLimit } from "./fabric/kernel-info.mjs";
import { hostKey } from "./fabric/native.mjs";
import { createComputeServer, serialize } from "./fabric/provider-http.mjs";
import * as machine from "./machine.mjs";

export { validateJob } from "./fabric/provider-http.mjs";

/**
 * @typedef {object} ProviderOptions
 * @property {string | URL} remote Manifest loaded by the host
 * @property {{ host: string, port: number }} [listen]
 * @property {string} [token] Bearer token required for serve()
 * @property {string[]} [allowOrigins]
 * @property {{ maxCpus?: number, maxMemoryMiB?: number, concurrency?: number, maxSeconds?: number }} [limits]
 * @property {{ key: string | Buffer, cert: string | Buffer }} [tls] PEM data
 * @property {string} [origin] Public HTTP(S) origin when it differs from the listen address
 */

const log = message => process.stderr.write(`[fabric-serve ${process.pid}] ${message}\n`);

async function secret(path, what) {
  const info = await stat(path);
  if (info.mode & 0o077) throw new Error(`${what} ${path} must be owner-only (chmod 600)`);
  return (await readFile(path, "utf8")).trim();
}

function revive(detail) {
  return Object.assign(new Error(detail.message), detail);
}

function hostPort(value, what) {
  const at = value?.lastIndexOf(":");
  const port = Number(value?.slice(at + 1));
  if (!value || at < 1 || !/^\d+$/.test(value.slice(at + 1)) || port > 65535) throw new Error(`${what} must be host:port`);
  return { host: value.slice(0, at).replace(/^\[(.*)\]$/, "$1"), port };
}

async function session() {
  const controller = new AbortController();
  const job = await new Promise(resolve => process.on("message", message => {
    if (message.type === "start") resolve(message.job);
    else if (message.type === "cancel") controller.abort(new DOMException(message.reason, "AbortError"));
  }));

  let outcome;
  try {
    const input = job.input?.base64 !== undefined ? Buffer.from(job.input.base64, "base64") : job.input;
    const result = await machine.run(job.command, job.args, {
      cpus: job.cpus, memoryMiB: job.memoryMiB, input, env: job.env, cwd: job.cwd, user: job.user,
      signal: controller.signal, onEvent: event => process.send({ type: "event", event }),
    });
    outcome = { type: "result", result };
  } catch (error) {
    outcome = { type: "error", error: serialize(error) };
  }
  process.send(outcome, error => process.exit(error ? 1 : 0));
}

async function spawnSession(entry, remote, job, { signal, onEvent }) {
  signal.throwIfAborted();
  const child = fork(entry, ["session"], {
    stdio: ["ignore", "inherit", "inherit", "ipc"], serialization: "advanced",
    env: { ...process.env, UNKERNEL_PROVIDER_REMOTE: String(remote) },
  });
  let outcome, killTimer;
  child.on("message", message => {
    if (message.type === "event") onEvent(message.event);
    else if (message.type === "result") outcome = { result: message.result };
    else if (message.type === "error") outcome = { error: revive(message.error) };
  });
  const cancel = () => {
    if (child.exitCode !== null || child.signalCode || !child.connected) return;
    child.send({ type: "cancel", reason: String(signal.reason?.message ?? signal.reason ?? "Cancelled") }, () => {});
    killTimer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const exited = once(child, "exit");
    child.send({ type: "start", job });
    if (signal.aborted) cancel();
    const [code, killed] = await exited;
    signal.throwIfAborted();
    if (outcome?.result) return outcome.result;
    if (outcome?.error) throw outcome.error;
    throw Object.assign(new Error(`The job process ended (${killed ?? `exit ${code}`}) without a result`), { name: "SessionCrashed", code });
  } finally {
    clearTimeout(killTimer);
    signal.removeEventListener("abort", cancel);
  }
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
  limits = {}, tls, origin }, entry) {
  const base = URL.canParse(remote) ? remote : pathToFileURL(remote);
  const [model, bytes] = await Promise.all([hardwareModel(), readAsset("unkernel.wasm", base)]);
  const host = hostname();
  const platform = hostKey();
  const cores = availableParallelism();
  const memoryMiB = Math.floor(totalmem() / 1048576);
  const memoryLimit = sharedMemory64LimitMiB();
  const cpuLimit = kernelCpuLimit(bytes);
  const kernel = { digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, cpuLimit };
  const maxCpus = Math.min(limits.maxCpus ?? cpuLimit, cpuLimit);
  const canBank = memoryLimit >= 16384 && (moduleIsMemory64(await WebAssembly.compile(bytes)) || __UNKERNEL_BANKED_IMAGE__ !== null);
  const maxMemoryMiB = Math.min(limits.maxMemoryMiB ?? 2048, memoryMiB, canBank ? Infinity : memoryLimit);
  const server = createComputeServer({
    token, log, allowOrigins, tls, origin,
    host: { name: host, platform, cores, kernel, hardwareModel: model },
    limits: { oneHostCpus: Math.min(cores, maxCpus), hostCores: cores, kernelCpuLimit: cpuLimit, hostName: host,
      maxCpus, maxMemoryMiB, concurrency: limits.concurrency ?? 1, maxSeconds: limits.maxSeconds ?? 3600 },
    capabilities: () => ({ provider: { name: "unkernel-fabric", remote }, host, platform,
      capabilities: { host: platform, hardwareModel: model, cores, memoryMiB, sharedArrayBuffer: typeof SharedArrayBuffer === "function",
        sharedMemory64LimitMiB: memoryLimit } }),
    startJob: (job, context) => spawnSession(entry, remote, job, context),
  });
  const listening = await startListening(server, listen);
  const { address } = listening;
  log(`execution provider on ${tls ? "https" : "http"}://${address.address}:${address.port} (remote ${remote})`);
  if (!tls && !["127.0.0.1", "::1", "localhost"].includes(listen.host)) {
    log("warning: plaintext HTTP on a non-loopback address; use --tls-key/--tls-cert outside a trusted network");
  }
  return { ...listening, async close() {
    server.cancelJobs();
    await listening.close();
  } };
}

export async function main(argv, { remote, entry }) {
  const [mode = "serve", ...rest] = argv;
  if (mode === "session") return session();

  const { values } = parseArgs({ args: rest, options: {
    remote: { type: "string" }, listen: { type: "string" }, "token-file": { type: "string" },
    "allow-origin": { type: "string", multiple: true }, "max-cpus": { type: "string" }, "max-memory-mib": { type: "string" },
    concurrency: { type: "string" }, "max-seconds": { type: "string" }, "tls-key": { type: "string" }, "tls-cert": { type: "string" },
    origin: { type: "string" } } });
  const numeric = name => values[name] === undefined ? undefined : Number(values[name]);
  const limits = { maxCpus: numeric("max-cpus"), maxMemoryMiB: numeric("max-memory-mib"),
    concurrency: numeric("concurrency"), maxSeconds: numeric("max-seconds") };
  if (mode !== "serve") throw new Error(`Unknown mode ${mode}; expected serve`);
  const token = await secret(values["token-file"] ?? "", "Token file");
  const tls = values["tls-key"] && { key: await readFile(values["tls-key"]), cert: await readFile(values["tls-cert"]) };
  const listen = hostPort(values.listen ?? "127.0.0.1:7700", "--listen");
  const { address, close } = await startProvider({ remote, listen, token, allowOrigins: values["allow-origin"], tls, limits,
    origin: values.origin }, entry);
  const shutdown = () => {
    process.off("SIGTERM", shutdown);
    process.off("SIGINT", shutdown);
    close().catch(error => { log(error.message); process.exitCode = 1; });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  process.stdout.write(`LISTENING ${JSON.stringify({ host: address.address, port: address.port })}\n`);
}
