import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerOptions as TlsOptions } from "node:https";
import { createServer as createHttpsServer } from "node:https";

import { checkHostCount } from "@fabric/guest/job-options";
import type { Job, JobContext, JobError, JobEvent, JobOutcome, PlacementDecision, ProviderCapabilities, ProviderLimits } from "./contract-pending.ts";
import { field, isRecord } from "./wire.ts";

export interface ComputeServerOptions {
  token: string;
  startJob(job: Job & { cpus: number }, context: JobContext): JobOutcome | Promise<JobOutcome>;
  capabilities(): ProviderCapabilities | Promise<ProviderCapabilities>;
  limits?: Partial<ProviderLimits>;
  allowOrigins?: readonly string[] | undefined;
  tls?: TlsOptions | undefined;
  log?: (message: string) => void;
  host?: { name?: string; platform?: string; cores?: number; kernel?: { digest: string | null; cpuLimit: number | undefined }; hardwareModel?: string | undefined };
  origin?: string | undefined;
}

const jobFields = ["cpus", "memoryMiB", "input", "env", "cwd", "user"];

const maxBody = 16 * 1048576;

class RequestError extends Error {
  declare status: number;
  declare error: JobError;

  constructor(status: number, error: JobError) {
    super(error.message);
    this.status = status;
    this.error = error;
  }
}

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

export function serialize(error: unknown): JobError {
  const name = field(error, "name");
  const code = field(error, "code");
  const capability = field(error, "capability");
  return { name: typeof name === "string" ? name : "Error", message: String(field(error, "message") ?? error),
    ...(code !== undefined && { code }),
    ...(capability !== undefined && { capability, reason: field(error, "reason") }) };
}

async function readBody(request: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  // No encoding is set on this incoming body, so Node delivers Buffer chunks.
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBody) throw new RequestError(413, { name: "TooLarge", message: `Request body exceeds ${maxBody} bytes` });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseJson(body: Buffer): unknown {
  try { return JSON.parse(body.toString("utf8")); }
  catch { throw new RequestError(400, { name: "BadRequest", message: "Request body is not JSON" }); }
}

const bad = (message: string) => new RequestError(400, { name: "BadRequest", message });

function isEnvironment(value: unknown): value is Job["env"] {
  return value !== null && typeof value === "object" && Object.values(value).every(item => typeof item === "string");
}

export function validateJob(body: unknown, limits: Pick<ProviderLimits, "maxMemoryMiB" | "maxCpus">): Job {
  if (!isRecord(body)) throw bad("Expected a JSON object");
  const unsupported = Object.keys(body).find(key => !jobFields.includes(key) && !["command", "args", "hosts"].includes(key));
  if (unsupported) throw bad(`Unsupported job field: ${unsupported}`);
  const { command, args = [], hosts, cpus, memoryMiB = Math.min(2048, limits.maxMemoryMiB), input, env, cwd, user } = body;
  try { checkHostCount(hosts); }
  catch (error) { throw bad(String(field(error, "message"))); }
  if (typeof command !== "string" || !command) throw bad("command must be a non-empty string");
  if (!Array.isArray(args) || !args.every((arg: unknown) => typeof arg === "string")) throw bad("args must be strings");
  if (cpus !== undefined && (typeof cpus !== "number" || !Number.isSafeInteger(cpus) || cpus < 1 || cpus > limits.maxCpus)) {
    throw bad(`cpus must be 1 to ${limits.maxCpus}, or omitted for every available core`);
  }
  if (typeof memoryMiB !== "number" || !Number.isSafeInteger(memoryMiB) || memoryMiB < 64 || memoryMiB > limits.maxMemoryMiB) {
    throw bad(`memoryMiB must be 64 to ${limits.maxMemoryMiB}`);
  }
  if (env !== undefined && !isEnvironment(env)) {
    throw bad("env values must be strings");
  }
  if (input !== undefined && typeof input !== "string" && !(isRecord(input) && typeof input.base64 === "string")) throw bad("input must be a string or { base64 }");
  if (cwd !== undefined && typeof cwd !== "string") throw bad("cwd must be a string");
  if (user !== undefined && typeof user !== "string" && !(typeof user === "number" && Number.isSafeInteger(user))) throw bad("user must be a name or uid");
  return { command, args, cpus, memoryMiB,
    // The base64 property was validated above. Preserve ancillary fields for startJob.
    input: input as Job["input"], env, cwd, user };
}

const failure = (status: number, name: string, message: string) => new RequestError(status, { name, message });

export function createComputeServer({ token, startJob, capabilities, limits, allowOrigins = [], tls, log = () => {},
  host = {}, origin }: ComputeServerOptions) {
  if (typeof token !== "string" || token.length < 16) throw new TypeError("An execution provider needs a bearer token of at least 16 characters");
  const expected = digest(`Bearer ${token}`);
  if (origin !== undefined) {
    const url = new URL(origin);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) throw new TypeError("Expected an HTTP(S) provider origin");
    origin = url.origin;
  }
  const active = new Map<string, { cpus: number; controller: AbortController }>();
  const config = { maxCpus: 4, maxMemoryMiB: 2048, concurrency: 1, maxSeconds: 3600, ...limits };
  const hostName = host.name ?? config.hostName ?? "this host";
  const kernel = host.kernel ?? { digest: null, cpuLimit: config.kernelCpuLimit ?? config.maxCpus };
  const maxGuestCpus = Math.min(config.maxCpus, kernel.cpuLimit ?? config.maxCpus);
  const usableCores = Math.min(config.oneHostCpus ?? maxGuestCpus, host.cores ?? maxGuestCpus, maxGuestCpus);
  let closing = false;
  const busy = () => closing || active.size >= config.concurrency;
  const freeCores = () => busy() ? 0 : Math.max(0, usableCores - [...active.values()].reduce((sum, slot) => sum + slot.cpus, 0));

  function ownOrigin() {
    if (origin) return origin;
    const listening = server.address();
    if (!listening || typeof listening === "string") throw new Error("The provider needs a TCP listening address");
    const { address, port } = listening;
    const host = address.includes(":") ? `[${address}]` : address;
    return new URL(`${tls ? "https" : "http"}://${host}:${port}`).origin;
  }

  function cors(request: IncomingMessage, response: ServerResponse) {
    const origin = request.headers.origin;
    if (origin && (allowOrigins.includes("*") || allowOrigins.includes(origin))) {
      response.setHeader("access-control-allow-origin", origin);
      response.setHeader("vary", "origin");
      response.setHeader("access-control-allow-headers", "authorization, content-type");
      response.setHeader("access-control-allow-methods", "GET, POST, DELETE");
      response.setHeader("access-control-max-age", "600");
    }
  }

  function reply(response: ServerResponse, status: number, body: unknown) {
    response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(body));
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    cors(request, response);
    if (request.method === "OPTIONS") { response.writeHead(204).end(); return; }
    const { pathname } = new URL(String(request.url), "http://provider");
    const supplied = digest(String(request.headers.authorization ?? ""));
    if (!timingSafeEqual(supplied, expected)) {
      response.setHeader("www-authenticate", "Bearer");
      return reply(response, 401, { error: { name: "Unauthorized", message: "A valid bearer token is required" } });
    }
    if (request.method === "GET" && pathname === "/v1/capabilities") {
      return reply(response, 200, { ...await capabilities(), limits: config, active: active.size, freeCores: freeCores() });
    }
    if (request.method === "GET" && pathname === "/v1/advert") {
      return reply(response, 200, { api: 1, maxGuestCpus, host: hostName, platform: host.platform ?? process.platform,
        hardwareModel: host.hardwareModel, cores: host.cores ?? config.hostCores ?? usableCores,
        freeCores: freeCores(), maxGuestMemoryMiB: config.maxMemoryMiB, kernel, active: active.size });
    }
    const cancellationId = /^\/v1\/runs\/([\da-f-]{36})$/i.exec(pathname)?.[1];
    if (request.method === "DELETE" && cancellationId) {
      active.get(cancellationId)?.controller.abort(new DOMException("The client cancelled the job", "AbortError"));
      response.writeHead(204).end();
      return;
    }
    if (request.method !== "POST" || pathname !== "/v1/runs") {
      return reply(response, 404, { error: { name: "NotFound", message: `${request.method} ${pathname} is not an endpoint` } });
    }

    const job = validateJob(parseJson(await readBody(request)), { ...config, maxCpus: usableCores });
    if (busy()) {
      response.setHeader("retry-after", "5");
      throw failure(429, "Busy", `This provider runs ${config.concurrency} job(s) at a time`);
    }

    const available = freeCores();
    const cpus = job.cpus ?? available;
    if (cpus < 1 || cpus > available) throw failure(429, "Busy", `This provider has ${available} free cores`);
    const limited = job.cpus === undefined && usableCores === config.kernelCpuLimit && (config.hostCores ?? 0) > usableCores
      ? ` This kernel brings up at most ${usableCores} CPUs on a host with ${config.hostCores} cores.` : "";
    const plan: PlacementDecision = { hosts: 1, providers: [{ provider: ownOrigin(), host: hostName, cpus }],
      reason: `The guest gets ${cpus} vCPU${cpus === 1 ? "" : "s"} and ${job.memoryMiB} MiB on ${hostName}.${limited}` };
    const id = randomUUID();
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => controller.abort(new DOMException(`Job exceeded ${config.maxSeconds} s`, "TimeoutError")),
      config.maxSeconds * 1000);
    active.set(id, { cpus, controller });
    let heartbeat, outcome;

    const disconnect = () => {
      if (!response.writableFinished) controller.abort(new DOMException("The client disconnected", "AbortError"));
    };
    response.once("close", disconnect);
    if (response.destroyed) disconnect();
    const started = Date.now();
    const send = (event: JobEvent) => {
      if (!response.writableEnded && !response.destroyed) response.write(`${JSON.stringify(event)}\n`);
    };
    try {
      signal.throwIfAborted();
      response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      log(`job ${id} accepted: ${job.command} cpus=${cpus} memoryMiB=${job.memoryMiB}`);
      send({ type: "accepted", id });
      send({ type: "plan", plan });
      heartbeat = setInterval(() => send({ type: "heartbeat" }), config.heartbeatMs ?? 15_000);
      const result = await startJob({ ...job, cpus }, { id, signal, onEvent: send });
      if (result?.placement) result.placement.decision = plan;
      outcome = { type: "result", result };
      log(`job ${id} finished in ${Date.now() - started} ms, exit ${result.exitCode}`);
    } catch (error) {
      if (!response.headersSent) throw error;
      outcome = { type: "error", error: serialize(error) };
      log(`job ${id} failed after ${Date.now() - started} ms: ${field(error, "name")}: ${field(error, "message")}`);
    } finally {
      clearTimeout(timer);
      clearInterval(heartbeat);
      active.delete(id);
    }
    send(outcome);
    response.end();
  }

  const listener = (request: IncomingMessage, response: ServerResponse) => handle(request, response).catch(error => {
    if (response.destroyed) return;
    if (response.headersSent) { response.end(); return; }
    reply(response, error instanceof RequestError ? error.status : 500,
      { error: error instanceof RequestError ? error.error : serialize(error) });
  });
  const server = tls ? createHttpsServer(tls, listener) : createHttpServer(listener);
  const cancelJobs = () => {
    closing = true;
    for (const { controller } of active.values()) {
      controller.abort(new DOMException("Provider is shutting down", "AbortError"));
    }
  };
  return Object.assign(server, { active, cancelJobs });
}
