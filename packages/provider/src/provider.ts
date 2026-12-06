import { createHash } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import type { Server as HttpServer } from "node:http";
import type { ServerOptions as TlsOptions } from "node:https";
import { readFile, stat } from "node:fs/promises";
import { availableParallelism, hostname, totalmem } from "node:os";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { moduleIsMemory64 } from "#unkernel-core";
import { readAsset } from "@fabric/guest/assets";
import { sharedMemory64LimitMiB } from "@fabric/guest/capabilities";
import { hardwareModel } from "@fabric/guest/hardware-model";
import { kernelCpuLimit } from "@fabric/guest/kernel-info";
import { hostKey } from "@fabric/guest/native";
import { createComputeServer, serialize, validateJob } from "./provider-http.ts";
import { providerMemoryLimits } from "./memory-budget.ts";
import * as machine from "@fabric/guest/machine";

import type { ComputeContext, ComputeJob, LegacyEvent, LegacyOutcome, ProviderLimits, SerializedError } from "./provider-http.ts";
import { field, isRecord } from "./wire.ts";

export { validateJob };

interface ListenAddress {
  host: string;
  port: number;
}

export interface ProviderOptions {
  remote: string | URL;
  listen?: ListenAddress;
  token: string;
  allowOrigins?: readonly string[] | undefined;
  limits?: Partial<Pick<ProviderLimits, "maxCpus" | "maxMemoryMiB" | "memoryBudgetMiB" | "concurrency" | "maxSeconds">>;
  tls?: TlsOptions | undefined;
  origin?: string | undefined;
}

type JobMessage =
  | { type: "event"; event: LegacyEvent }
  | { type: "result"; result: LegacyOutcome }
  | { type: "error"; error: SerializedError };

const log = (message: string) => process.stderr.write(`[fabric-serve ${process.pid}] ${message}\n`);

async function secret(path: string, what: string) {
  const info = await stat(path);
  if (info.mode & 0o077) throw new Error(`${what} ${path} must be owner-only (chmod 600)`);
  return (await readFile(path, "utf8")).trim();
}

function revive(detail: SerializedError) {
  return Object.assign(new Error(detail.message), detail);
}

function hostPort(value: string, what: string): ListenAddress {
  const at = value.lastIndexOf(":");
  const port = Number(value.slice(at + 1));
  if (!value || at < 1 || !/^\d+$/.test(value.slice(at + 1)) || port > 65535) throw new Error(`${what} must be host:port`);
  return { host: value.slice(0, at).replace(/^\[(.*)\]$/, "$1"), port };
}

async function session() {
  const send = process.send?.bind(process);
  if (!send) throw new Error("A job session requires an IPC channel");
  const controller = new AbortController();
  const job = await new Promise<ComputeJob>((resolve, reject) => process.on("message", (message: unknown) => {
    if (!isRecord(message)) return;
    if (message.type === "start") {
      try {
        resolve(validateJob(message.job, { maxCpus: Number.MAX_SAFE_INTEGER, maxMemoryMiB: Number.MAX_SAFE_INTEGER }));
      } catch (error) { reject(error); }
    } else if (message.type === "cancel" && typeof message.reason === "string") {
      controller.abort(new DOMException(message.reason, "AbortError"));
    }
  }));

  let outcome: JobMessage;
  try {
    const input = typeof job.input === "object" ? Buffer.from(job.input.base64, "base64") : job.input;
    const result = await machine.run(job.command, job.args, {
      cpus: job.cpus, memoryMiB: job.memoryMiB, input, env: job.env, cwd: job.cwd, user: job.user,
      signal: controller.signal, onEvent: event => send({ type: "event", event }),
    });
    outcome = { type: "result", result };
  } catch (error) {
    outcome = { type: "error", error: serialize(error) };
  }
  send(outcome, error => process.exit(error ? 1 : 0));
}

function isEvent(value: unknown): value is LegacyEvent {
  return isRecord(value) && typeof value.type === "string";
}

function isOutcome(value: unknown): value is LegacyOutcome {
  return isRecord(value) && (value.exitCode === null || typeof value.exitCode === "number") &&
    (value.placement === undefined || isRecord(value.placement) && typeof value.placement.mode === "string");
}

function isJobError(value: unknown): value is SerializedError {
  return isRecord(value) && typeof value.name === "string" && typeof value.message === "string";
}

async function spawnSession(entry: string | undefined, remote: string | URL, job: ComputeJob, { signal, onEvent }: ComputeContext) {
  signal.throwIfAborted();
  if (entry === undefined) throw new Error("The provider needs a job session entry point");
  const child = fork(entry, ["session"], {
    stdio: ["ignore", "inherit", "inherit", "ipc"], serialization: "advanced",
    env: { ...process.env, UNKERNEL_PROVIDER_REMOTE: String(remote) },
  });
  const completion: { result?: LegacyOutcome; error?: Error } = {};
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  child.on("message", (message: unknown) => {
    if (!isRecord(message)) return;
    if (message.type === "event" && isEvent(message.event)) onEvent(message.event);
    else if (message.type === "result" && isOutcome(message.result)) completion.result = message.result;
    else if (message.type === "error" && isJobError(message.error)) completion.error = revive(message.error);
  });
  const cancel = () => {
    if (child.exitCode !== null || child.signalCode || !child.connected) return;
    child.send({ type: "cancel", reason: String(field(signal.reason, "message") ?? signal.reason ?? "Cancelled") }, () => {});
    killTimer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const exited = once(child, "exit");
    child.send({ type: "start", job });
    if (signal.aborted) cancel();
    const [code, killed]: unknown[] = await exited;
    signal.throwIfAborted();
    if (completion.result) return completion.result;
    if (completion.error) throw completion.error;
    throw Object.assign(new Error(`The job process ended (${killed ?? `exit ${code}`}) without a result`), { name: "SessionCrashed", code });
  } finally {
    clearTimeout(killTimer);
    signal.removeEventListener("abort", cancel);
  }
}

async function startListening<T extends HttpServer>(server: T, { host, port }: ListenAddress) {
  server.listen(port, host);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The provider needs a TCP listening address");
  return { server, address, close: () => server[Symbol.asyncDispose]() };
}

export function serve(options: ProviderOptions) {
  return startProvider(options, process.argv[1]);
}

async function startProvider({ remote, listen = { host: "127.0.0.1", port: 7700 }, token, allowOrigins,
  limits = {}, tls, origin }: ProviderOptions, entry: string | undefined) {
  const base = typeof remote === "string" && !URL.canParse(remote) ? pathToFileURL(remote) : remote;
  const [model, bytes] = await Promise.all([hardwareModel(), readAsset("unkernel.wasm", base)]);
  const host = hostname();
  const platform = hostKey();
  const cores = availableParallelism();
  const memoryMiB = Math.floor(totalmem() / 1048576);
  const memoryLimit = sharedMemory64LimitMiB();
  const cpuLimit = kernelCpuLimit(bytes);
  const kernel = { digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, cpuLimit };
  const maxCpus = Math.min(limits.maxCpus ?? cpuLimit ?? NaN, cpuLimit ?? NaN);
  const canBank = memoryLimit >= 16384 && (moduleIsMemory64(await WebAssembly.compile(bytes)) || __UNKERNEL_BANKED_IMAGE__ !== null);
  const memoryLimits = providerMemoryLimits(limits, { engineMemoryLimitMiB: canBank ? Infinity : memoryLimit });
  const server = createComputeServer({
    token, log, allowOrigins, tls, origin,
    host: { name: host, platform, cores, kernel, hardwareModel: model },
    limits: { oneHostCpus: Math.min(cores, maxCpus), hostCores: cores, ...(cpuLimit !== undefined && { kernelCpuLimit: cpuLimit }), hostName: host,
      maxCpus, ...memoryLimits, concurrency: limits.concurrency ?? 1, maxSeconds: limits.maxSeconds ?? 3600 },
    capabilities: () => ({ provider: { name: "unkernel-fabric", remote }, host, platform,
      capabilities: { host: platform, hardwareModel: model, cores, memoryMiB, memoryLimitMiB: memoryLimits.memoryLimitMiB,
        sharedArrayBuffer: typeof SharedArrayBuffer === "function",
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

export async function main(argv: string[], { remote, entry }: { remote: string | URL; entry: string }) {
  const [mode = "serve", ...rest] = argv;
  if (mode === "session") return session();

  const { values } = parseArgs({ args: rest, options: {
    remote: { type: "string" }, listen: { type: "string" }, "token-file": { type: "string" },
    "allow-origin": { type: "string", multiple: true }, "max-cpus": { type: "string" }, "max-memory-mib": { type: "string" },
    "memory-budget-mib": { type: "string" },
    concurrency: { type: "string" }, "max-seconds": { type: "string" }, "tls-key": { type: "string" }, "tls-cert": { type: "string" },
    origin: { type: "string" } } });
  const numeric = (name: "max-cpus" | "max-memory-mib" | "memory-budget-mib" | "concurrency" | "max-seconds") =>
    values[name] === undefined ? undefined : Number(values[name]);
  const maxCpus = numeric("max-cpus"), maxMemoryMiB = numeric("max-memory-mib");
  const memoryBudgetMiB = numeric("memory-budget-mib");
  const concurrency = numeric("concurrency"), maxSeconds = numeric("max-seconds");
  const limits = { ...(maxCpus !== undefined && { maxCpus }), ...(maxMemoryMiB !== undefined && { maxMemoryMiB }),
    ...(memoryBudgetMiB !== undefined && { memoryBudgetMiB }),
    ...(concurrency !== undefined && { concurrency }), ...(maxSeconds !== undefined && { maxSeconds }) };
  if (mode !== "serve") throw new Error(`Unknown mode ${mode}; expected serve`);
  const token = await secret(values["token-file"] ?? "", "Token file");
  let tls: TlsOptions | undefined;
  if (values["tls-key"]) {
    if (!values["tls-cert"]) throw new TypeError("--tls-key requires --tls-cert");
    tls = { key: await readFile(values["tls-key"]), cert: await readFile(values["tls-cert"]) };
  }
  const listen = hostPort(values.listen ?? "127.0.0.1:7700", "--listen");
  const { address, close } = await startProvider({ remote, listen, token, allowOrigins: values["allow-origin"], tls, limits,
    origin: values.origin }, entry);
  const shutdown = () => {
    process.off("SIGTERM", shutdown);
    process.off("SIGINT", shutdown);
    close().catch(error => { log(String(field(error, "message"))); process.exitCode = 1; });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  process.stdout.write(`LISTENING ${JSON.stringify({ host: address.address, port: address.port })}\n`);
}

