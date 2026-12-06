import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerOptions as TlsOptions } from "node:https";
import { createServer as createHttpsServer } from "node:https";
import { TLSSocket } from "node:tls";

import type { JobScope } from "@fabric/contract/membership";
import { tlsPeerId } from "@fabric/contract/membership-tls";
import { MembershipError } from "./membership-store.ts";
import { captureOutput, parseJobId, parseJobJson, parseMountGrant, parseProviderId, parseReceipt } from "@fabric/contract";
import type { Mount, MountGrant } from "@fabric/contract";
import { membershipWire } from "@fabric/contract/membership";
import type { GuestReceipt, JobEvent as ContractEvent, JobId, JobOutcome as ContractOutcome, ProcessJob, ProviderId } from "@fabric/contract";
import { checkHostCount } from "@fabric/guest/job-options";
import { field, isRecord, parseLegacyJson } from "./wire.ts";

// The pre-contract `/jobs` wire: the job body `validateJob` accepts, the
// events and outcome it streams back, and the limits it admits against.
export interface ComputeJob {
  command: string;
  args: string[];
  cpus: number | undefined;
  memoryMiB: number;
  input: string | { base64: string } | undefined;
  env: Record<string, string> | string[] | undefined;
  cwd: string | undefined;
  user: string | number | undefined;
  /** A guest job pinned to one backend. Without it the provider rule chooses. */
  backend?: "native-vm" | "wasm";
  mounts?: readonly { at: string; mode: "ro" | "rw"; grant: MountGrant }[];
}

export interface PlacementDecision {
  hosts: 1;
  providers: { provider: string; host: string; cpus: number }[];
  reason: string;
}

export interface LegacyOutcome {
  exitCode: number | null;
  command?: string;
  args?: readonly string[];
  stdout?: string;
  stderr?: string;
  signal?: string | number | null;
  /** The guest backend that ran the job, and why the provider rule fell back from native-vm. */
  backend?: GuestReceipt["backend"];
  fallback?: GuestReceipt["fallback"];
  placement?: { decision?: PlacementDecision; mode: string; guest?: {
    onlineCpus?: number | undefined;
    online?: string | undefined;
    linuxMemTotalMiB?: number | undefined;
  } };
  timing?: { bootMs: number | undefined; execMs: number; stopMs: number };
}

export interface LegacyEvent {
  type: string;
  [field: string]: unknown;
}

export interface ComputeContext {
  id: string;
  signal: AbortSignal;
  onEvent(event: LegacyEvent): void | Promise<void>;
}

/** An error as it crosses the wire or a process boundary. */
export interface SerializedError {
  name: string;
  message: string;
  code?: unknown;
  capability?: unknown;
  reason?: unknown;
}

export interface ProviderLimits {
  maxCpus: number;
  maxMemoryMiB: number;
  /** Aggregate declared guest RAM; process jobs do not consume this budget. */
  memoryBudgetMiB?: number;
  memoryLimitMiB?: number;
  memoryHeadroomMiB?: number;
  concurrency: number;
  maxSeconds: number;
  oneHostCpus?: number;
  hostCores?: number;
  kernelCpuLimit?: number;
  hostName?: string;
  heartbeatMs?: number;
}

export interface LegacyCapabilities {
  backend?: string;
  host?: string;
  platform?: string;
  workspaces?: string[];
  provider?: { name: string; remote: string | URL };
  capabilities?: {
    host: string;
    hardwareModel?: string | undefined;
    cores: number;
    memoryMiB: number;
    memoryLimitMiB?: number;
    sharedArrayBuffer: boolean;
    sharedMemory64LimitMiB: number;
  };
  [field: string]: unknown;
}

type SendJobEvent = (event: ContractEvent) => void | Promise<void>;

interface WorkspaceStream {
  providerId: string;
  prepare(job: ProcessJob, id: JobId, provider: ProviderId): Promise<
    (signal: AbortSignal, send: SendJobEvent) => Promise<ContractOutcome>>;
}

export interface ComputeMembership {
  origin(): string;
  route(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<boolean>;
  authorize(request: IncomingMessage, scope: JobScope): ProviderId | Promise<ProviderId>;
}

export type ComputeAccess =
  | { token: string; membership?: never }
  | { membership: ComputeMembership; token?: never };

export type ComputeServerOptions = ComputeAccess & {
  startJob(job: ComputeJob & { cpus: number }, context: ComputeContext): LegacyOutcome | Promise<LegacyOutcome>;
  capabilities(): LegacyCapabilities | Promise<LegacyCapabilities>;
  limits?: Partial<ProviderLimits>;
  allowOrigins?: readonly string[] | undefined;
  tls?: TlsOptions | undefined;
  log?: (message: string) => void;
  host?: { name?: string; platform?: string; cores?: number; kernel?: { digest: string | null; cpuLimit: number | undefined }; hardwareModel?: string | undefined };
  origin?: string | undefined;
  workspaceStream?: WorkspaceStream;
  /** Guest backends this provider advertises. A job's result names the one that ran it; Wasm is the default. */
  guestBackends?: readonly GuestReceipt["backend"][];
  /** The pre-contract run endpoint also supports a pure workspace-process adapter. */
  legacyIsolation?: "guest" | "process";
  files?: { route(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<boolean> };
}

const jobFields = ["cpus", "memoryMiB", "input", "env", "cwd", "user"];

const maxBody = 16 * 1048576;

class RequestError extends Error {
  declare status: number;
  declare error: SerializedError;

  constructor(status: number, error: SerializedError) {
    super(error.message);
    this.status = status;
    this.error = error;
  }
}

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

function cancellationProof(request: IncomingMessage, scope: JobScope) {
  const peer = scope === "workspace-commands" && request.socket instanceof TLSSocket
    ? tlsPeerId(request.socket)
    : undefined;
  return digest(JSON.stringify([request.headers.authorization, peer]));
}

export function serialize(error: unknown): SerializedError {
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
  try { return parseLegacyJson(body.toString("utf8")); }
  catch { throw new RequestError(400, { name: "BadRequest", message: "Request body is not JSON" }); }
}

const bad = (message: string) => new RequestError(400, { name: "BadRequest", message });

function requestHeader(value: string | string[] | undefined) {
  if (typeof value === "string") return value;
  if (value?.length === 1 && value[0]) return value[0];
  return undefined;
}

function grantedMounts(header: string | undefined, mounts: readonly Mount[], job: JobId) {
  if (!header) throw bad("A guest mount needs a grant from the exporting provider");
  let parsed: unknown;
  try { parsed = membershipWire.document(new TextEncoder().encode(header)); }
  catch { throw bad("The mount grant header is not a JSON list"); }
  if (!Array.isArray(parsed) || parsed.length !== mounts.length) throw bad("Each guest mount needs its own grant");
  return mounts.map((mount, index) => {
    const grant = parseMountGrant(parsed[index]);
    if (!grant.ok) throw bad(`${grant.error.path}: ${grant.error.message}`);
    if (grant.value.export !== mount.export || grant.value.mode !== mount.mode || grant.value.job !== job) {
      throw bad("The mount grant does not match this guest job");
    }
    return { at: mount.at, mode: mount.mode, grant: grant.value };
  });
}

function isEnvironment(value: unknown): value is ComputeJob["env"] {
  return value !== null && typeof value === "object" && Object.values(value).every(item => typeof item === "string");
}

export function validateJob(body: unknown, limits: Pick<ProviderLimits, "maxMemoryMiB" | "maxCpus">): ComputeJob {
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
  let wireInput: ComputeJob["input"];
  if (input === undefined || typeof input === "string") wireInput = input;
  else if (isRecord(input) && typeof input.base64 === "string") wireInput = { ...input, base64: input.base64 };
  else throw bad("input must be a string or { base64 }");
  if (cwd !== undefined && typeof cwd !== "string") throw bad("cwd must be a string");
  if (user !== undefined && typeof user !== "string" && !(typeof user === "number" && Number.isSafeInteger(user))) throw bad("user must be a name or uid");
  return { command, args, cpus, memoryMiB, input: wireInput, env, cwd, user };
}

const failure = (status: number, name: string, message: string) => new RequestError(status, { name, message });

/** The reference native image does not boot below this. */
const nativeVmMinimumMiB = 128;

/** Why a guest job needs the Wasm guest even where native-vm is ready, or undefined. Decided before the job starts. */
export function nativeVmUnsupported(job: { readonly mounts?: readonly unknown[] | undefined; readonly memoryMiB?: number | undefined }) {
  if (job.mounts?.length) return "A native-vm guest cannot mount a Fabric export yet";
  if (job.memoryMiB !== undefined && job.memoryMiB < nativeVmMinimumMiB) {
    return `A native-vm guest needs at least ${nativeVmMinimumMiB} MiB and this job asked for ${job.memoryMiB} MiB`;
  }
  return undefined;
}

export function createComputeServer({ token, membership, startJob, capabilities, limits, allowOrigins = [], tls, log = () => {},
  host = {}, origin, workspaceStream, guestBackends, files, legacyIsolation = "guest" }: ComputeServerOptions) {
  if (membership ? !tls || token !== undefined : typeof token !== "string" || token.length < 16) {
    throw new TypeError("An enrolled provider needs TLS. A legacy provider needs a bearer token of at least 16 characters");
  }
  const expected = token === undefined ? undefined : digest(`Bearer ${token}`);
  const identity = workspaceStream && parseProviderId(workspaceStream.providerId);
  if (identity && !identity.ok) throw new TypeError(identity.error.message);
  if (origin !== undefined) {
    const url = new URL(origin);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) throw new TypeError("Expected an HTTP(S) provider origin");
    origin = url.origin;
  }
  const guestBackend = guestBackends?.find(backend => backend.kind === "wasm") ?? guestBackends?.[0];
  const active = new Map<string, { cpus: number; memoryMiB: number; controller: AbortController; member?: ProviderId; cancelProof?: Buffer; scope: JobScope }>();
  const config = { maxCpus: 4, maxMemoryMiB: 2048, concurrency: 1, maxSeconds: 3600, ...limits };
  // Embedded callers have no OS probe. Keep their existing concurrency
  // allowance finite; provider startup supplies a host-derived budget.
  config.memoryBudgetMiB ??= config.maxMemoryMiB * config.concurrency;
  if (!Number.isSafeInteger(config.memoryBudgetMiB) || config.memoryBudgetMiB < 64) {
    throw new RangeError("memoryBudgetMiB must be a safe integer of at least 64 MiB");
  }
  // Legacy process adapters accept this old option without allocating guest RAM.
  // Preserve their validation ceiling; guest defaults must fit an empty provider.
  if (legacyIsolation === "guest") config.maxMemoryMiB = Math.min(config.maxMemoryMiB, config.memoryBudgetMiB);
  const hostName = host.name ?? config.hostName ?? "this host";
  const kernel = host.kernel ?? { digest: null, cpuLimit: config.kernelCpuLimit ?? config.maxCpus };
  const maxGuestCpus = Math.min(config.maxCpus, kernel.cpuLimit ?? config.maxCpus);
  const usableCores = Math.min(config.oneHostCpus ?? maxGuestCpus, host.cores ?? maxGuestCpus, maxGuestCpus);
  let closing = false;
  const busy = () => closing || active.size >= config.concurrency;
  const freeCores = () => busy() ? 0 : Math.max(0, usableCores - [...active.values()].reduce((sum, slot) => sum + slot.cpus, 0));
  const reservedMemoryMiB = () => [...active.values()].reduce((sum, slot) => sum + slot.memoryMiB, 0);
  const freeMemoryMiB = () => closing ? 0 : Math.max(0, config.memoryBudgetMiB! - reservedMemoryMiB());
  const memoryCapacity = () => ({ memoryBudgetMiB: config.memoryBudgetMiB,
    reservedMemoryMiB: reservedMemoryMiB(), freeMemoryMiB: freeMemoryMiB() });

  function ownOrigin() {
    if (membership) return membership.origin();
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
    if (files && await files.route(request, response, pathname)) return;
    if (membership && await membership.route(request, response, pathname)) return;
    const supplied = digest(String(request.headers.authorization ?? ""));
    if (expected && !timingSafeEqual(supplied, expected)) {
      response.setHeader("www-authenticate", "Bearer");
      return reply(response, 401, { error: { name: "Unauthorized", message: "A valid bearer token is required" } });
    }
    if (!membership && request.method === "GET" && pathname === "/v1/capabilities") {
      return reply(response, 200, { ...await capabilities(), limits: config, active: active.size, freeCores: freeCores(),
        ...(legacyIsolation === "guest" && memoryCapacity()) });
    }
    if (!membership && request.method === "GET" && pathname === "/v1/advert") {
      return reply(response, 200, { api: 1, maxGuestCpus, host: hostName, platform: host.platform ?? process.platform,
        hardwareModel: host.hardwareModel, cores: host.cores ?? config.hostCores ?? usableCores,
        freeCores: freeCores(), maxGuestMemoryMiB: config.maxMemoryMiB, kernel, active: active.size,
        ...(legacyIsolation === "guest" && memoryCapacity()) });
    }
    const typedPath = /^\/v1\/(jobs|guest-jobs)\/([^/]+)\/([\da-f-]{36})$/.exec(pathname);
    const typedId = typedPath && parseJobId(typedPath[3]);
    const target = identity?.ok && typedId && typedId.ok && typedPath?.[2] === identity.value
      ? { id: typedId.value, provider: identity.value } : undefined;
    const workspace = target && typedPath?.[1] === "jobs" && workspaceStream
      ? { ...target, prepare: workspaceStream.prepare } : undefined;
    const guest = target && typedPath?.[1] === "guest-jobs" && membership && guestBackends && guestBackend
      ? { ...target, backends: guestBackends, backend: guestBackend } : undefined;
    const cancellationId = workspace?.id ?? guest?.id ?? /^\/v1\/runs\/([\da-f-]{36})$/i.exec(pathname)?.[1];
    const scope: JobScope = workspace ? "workspace-commands" : "guest-jobs";
    if (request.method === "DELETE" && cancellationId) {
      const job = active.get(cancellationId);
      const matchesAdmission = job?.scope === scope && job.cancelProof &&
        timingSafeEqual(job.cancelProof, cancellationProof(request, scope));
      if (membership && !matchesAdmission) {
        const member = await membership.authorize(request, scope);
        if (job && (job.member !== member || job.scope !== scope)) {
          throw failure(403, "Forbidden", "This grant does not own the job");
        }
      }
      job?.controller.abort(new DOMException("The client cancelled the job", "AbortError"));
      response.writeHead(204).end();
      return;
    }
    if (request.method !== "POST" || (!workspace && !guest && pathname !== "/v1/runs")) {
      throw failure(404, "NotFound", `${request.method} ${pathname} is not an endpoint`);
    }

    if (membership) await membership.authorize(request, scope);
    const body = await readBody(request);
    let run: { id?: JobId; cpus: number | undefined; memoryMiB: number; timeoutMs?: number;
      execute(cpus: number, context: ComputeContext, send: SendJobEvent): Promise<LegacyEvent | ContractOutcome> };
    if (workspace || guest) {
      let source;
      try { source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body); }
      catch { throw bad("Expected UTF-8 JSON"); }
      const parsed = parseJobJson(source);
      if (!parsed.ok) throw bad(`${parsed.error.path}: ${parsed.error.message}`);
      const job = parsed.value;
      if (job.cpus !== undefined && job.cpus > usableCores) throw bad(`cpus must be 1 to ${usableCores}, or omitted for every available core`);
      run = { id: (workspace ?? guest)!.id, cpus: job.cpus,
        memoryMiB: job.isolation === "guest" ? job.memoryMiB ?? Math.min(2048, config.maxMemoryMiB) : 0,
        ...(job.timeoutMs !== undefined && { timeoutMs: job.timeoutMs }),
        execute: workspace ? await prepareWorkspace() : prepareGuest() };

      async function prepareWorkspace(): Promise<typeof run.execute> {
        if (!workspace || job.isolation !== "process") throw bad("This endpoint supports workspace process jobs");
        const execute = await workspace.prepare(job, workspace.id, workspace.provider);
        return async (cpus, { signal }, send) => {
          const started = Date.now();
          log(`job ${workspace.id} admitted: ${job.command} cpus=${cpus}`);
          const outcome = await execute(signal, send);
          log(`job ${workspace.id} finished in ${Date.now() - started} ms, status ${outcome.status}`);
          return outcome;
        };
      }

      function prepareGuest(): typeof run.execute {
        if (!guest || job.isolation !== "guest") throw bad("This endpoint supports guest jobs");
        if (job.where.kind === "here" || (job.where.kind === "provider" && job.where.id !== guest.provider)) {
          throw bad("Guest placement does not match the receiving provider");
        }
        if (job.backend && !guest.backends.some(backend => backend.kind === job.backend)) {
          throw bad(`This provider has no ${job.backend} backend`);
        }
        const nativeLimit = job.backend === "native-vm" ? nativeVmUnsupported(job) : undefined;
        if (nativeLimit) throw bad(`${nativeLimit}. Use the wasm backend`);
        const grants = request.headers["x-fabric-mount-grants"];
        const requestJob = validateJob({ command: job.command, args: job.args, cpus: job.cpus, memoryMiB: job.memoryMiB,
          env: job.env, input: job.input, cwd: job.cwd, user: job.user }, { ...config, maxCpus: usableCores });
        const mounts = job.mounts?.length ? grantedMounts(requestHeader(grants), job.mounts, guest.id) : undefined;
        return async (cpus, context, send) => {
          send({ type: "accepted", job: guest.id, provider: guest.provider });
          const result = await startJob({ ...requestJob, cpus, ...(job.backend && { backend: job.backend }), ...(mounts && { mounts }) },
            { ...context, onEvent: event => {
              if (event.type !== "booted") return;
              send({ type: "booted", backend: guest.backends.find(backend => backend.kind === event.backend) ?? guest.backend });
            } });
          const observed = result.placement?.guest;
          const receipt = parseReceipt({ kind: "guest", job: guest.id, provider: { id: guest.provider, name: hostName },
            backend: result.backend ?? guest.backend, ...(result.fallback && { fallback: result.fallback }), placement: { onlineCpus: observed?.onlineCpus, cpuList: observed?.online,
              memoryMiB: observed?.linuxMemTotalMiB }, timings: { queuedMs: 0, bootMs: result.timing?.bootMs,
              execMs: result.timing?.execMs, stopMs: result.timing?.stopMs },
            decided: { provider: job.where.kind === "provider" ? "pinned" : "first-fit", backend: job.backend ? "pinned" : "provider-rule" } });
          if (!receipt.ok) throw Error(`Invalid guest receipt at ${receipt.error.path}. ${receipt.error.message}`);
          const output = captureOutput();
          output.append("stdout", result.stdout ?? "");
          output.append("stderr", result.stderr ?? "");
          send({ type: "stopped" });
          if (context.signal.aborted || result.signal != null) {
            return { status: "killed", signal: String(result.signal ?? context.signal.reason.name), receipt: receipt.value, ...output.finish() };
          }
          if (result.exitCode === null) throw Error("The guest did not report an exit status");
          return { status: "done", exitCode: result.exitCode, receipt: receipt.value, ...output.finish() };
        };
      }
    } else {
      const job = validateJob(parseJson(body), { ...config, maxCpus: usableCores });
      run = { cpus: job.cpus, memoryMiB: legacyIsolation === "guest" ? job.memoryMiB : 0, async execute(cpus, context) {
        const started = Date.now();
        const limited = job.cpus === undefined && usableCores === config.kernelCpuLimit && (config.hostCores ?? 0) > usableCores
          ? ` This kernel brings up at most ${usableCores} CPUs on a host with ${config.hostCores} cores.` : "";
        const plan: PlacementDecision = { hosts: 1, providers: [{ provider: ownOrigin(), host: hostName, cpus }],
          reason: `The guest gets ${cpus} vCPU${cpus === 1 ? "" : "s"} and ${job.memoryMiB} MiB on ${hostName}.${limited}` };
        log(`job ${context.id} accepted: ${job.command} cpus=${cpus} memoryMiB=${job.memoryMiB}`);
        context.onEvent({ type: "accepted", id: context.id });
        context.onEvent({ type: "plan", plan });
        const result = await startJob({ ...job, cpus }, context);
        if (result?.placement) result.placement.decision = plan;
        log(`job ${context.id} finished in ${Date.now() - started} ms, exit ${result.exitCode}`);
        return { type: "result", result };
      } };
    }
    const member = await membership?.authorize(request, scope);
    if (busy()) {
      response.setHeader("retry-after", "5");
      throw failure(429, "Busy", `This provider runs ${config.concurrency} job(s) at a time`);
    }

    const available = freeCores();
    const cpus = run.cpus ?? available;
    if (cpus < 1 || cpus > available) throw failure(429, "Busy", `This provider has ${available} free cores`);
    const memory = freeMemoryMiB();
    if (run.memoryMiB > memory) {
      response.setHeader("retry-after", "5");
      throw failure(429, "Busy", `This provider has ${memory} MiB of unreserved guest memory in its ${config.memoryBudgetMiB} MiB budget; the guest requires ${run.memoryMiB} MiB`);
    }
    const id = run.id ?? randomUUID();
    if (active.has(id)) throw failure(409, "JobActive", "This job is already active");
    const controller = new AbortController();
    const { signal } = controller;
    const timeoutMs = Math.min(config.maxSeconds * 1000, run.timeoutMs ?? Infinity);
    const timer = setTimeout(() => controller.abort(new DOMException(`Job exceeded ${timeoutMs / 1000} s`, "TimeoutError")), timeoutMs);
    // No await separates the resource checks from this reservation. A second
    // admission sees RAM held until execute finishes, including cancellation.
    active.set(id, { cpus, memoryMiB: run.memoryMiB, controller, scope, ...(member && { member, cancelProof: cancellationProof(request, scope) }) });
    let heartbeat, outcome;

    const disconnect = () => {
      if (!response.writableFinished) controller.abort(new DOMException("The client disconnected", "AbortError"));
    };
    response.once("close", disconnect);
    if (response.destroyed) disconnect();
    const started = Date.now();
    let streamIncomplete = false;
    let draining: Promise<void> | undefined;
    const send = (event: LegacyEvent | ContractEvent) => {
      if (streamIncomplete || response.writableEnded || response.destroyed) return;
      if (response.write(`${JSON.stringify(event)}\n`) || event.type !== "output") return;
      draining ??= once(response, "drain", { signal }).then(() => {}, () => { streamIncomplete = true; })
        .finally(() => { draining = undefined; });
      return draining;
    };
    try {
      signal.throwIfAborted();
      response.setHeader("content-type", "application/x-ndjson");
      response.setHeader("cache-control", "no-store");
      response.setHeader("x-content-type-options", "nosniff");
      if (guest) heartbeat = setInterval(() => { if (!response.destroyed) response.write("\n"); }, config.heartbeatMs ?? 15_000);
      else if (!workspace) heartbeat = setInterval(() => send({ type: "heartbeat" }), config.heartbeatMs ?? 15_000);
      outcome = await run.execute(cpus, { id, signal, onEvent: send }, send);
    } catch (error) {
      if (!response.headersSent) throw error;
      if (workspace) { response.destroy(); return; }
      outcome = guest ? { status: "lost", provider: guest.provider, reason: serialize(error).message || "The guest run failed" }
        : { type: "error", error: serialize(error) };
      log(`job ${id} failed after ${Date.now() - started} ms: ${field(error, "name")}: ${field(error, "message")}`);
    } finally {
      clearTimeout(timer);
      clearInterval(heartbeat);
      active.delete(id);
    }
    if (streamIncomplete) response.destroy();
    else if (!response.destroyed) response.end(`${JSON.stringify(outcome)}\n`);
  }

  const listener = (request: IncomingMessage, response: ServerResponse) => handle(request, response).catch(error => {
    if (response.destroyed) return;
    if (response.headersSent) { response.end(); return; }
    const rejection = error instanceof RequestError || error instanceof MembershipError;
    if (rejection && request.url?.startsWith("/v1/guest-jobs/")) {
      reply(response, error.status, { status: "refused", reason: { kind: "no-fit", providers: [
        { name: hostName, state: "ready", why: error.message },
      ] } });
    } else reply(response, rejection ? error.status : 500, { error: error instanceof RequestError ? error.error : serialize(error) });
  });
  const server = tls ? createHttpsServer(tls, listener) : createHttpServer(listener);
  const cancelJobs = () => {
    closing = true;
    for (const { controller } of active.values()) {
      controller.abort(new DOMException("Provider is shutting down", "AbortError"));
    }
  };
  return Object.assign(server, { active, cancelJobs, freeCores, freeMemoryMiB, reservedMemoryMiB,
    freeSlots: () => closing ? 0 : config.concurrency - active.size });
}

