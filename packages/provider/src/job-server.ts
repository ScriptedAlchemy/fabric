import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerOptions as TlsOptions } from "node:https";
import { createServer as createHttpsServer } from "node:https";
import { TLSSocket } from "node:tls";

import type { JobScope } from "@fabric/contract/membership";
import { socketTransferLink, tlsPeerId } from "@fabric/contract/membership-tls";
import { MembershipError } from "./membership-store.ts";
import { captureOutput, guestRootBuilder, guestRootHeader, parseGuestRootJson, parseJobId, parseJobJson, parseMountGrant,
  parseProviderId, parseReceipt, parseRootRdmaRequest, rootRdmaHeader } from "@fabric/contract";
import type { GuestJob, Job, JobTransfer, Mount, MountGrant } from "@fabric/contract";
import { guestWorkingSetMiB, membershipWire, wasmGuestMaximumMiB } from "@fabric/contract/membership";
import type { GuestReceipt, JobEvent as ContractEvent, JobId, JobOutcome as ContractOutcome, ProcessJob, ProviderId } from "@fabric/contract";
import { RootArchiveError } from "@fabric/guest/root-image";
import type { GuestRoots } from "./guest-roots.ts";
import { defaultMemoryFloorMiB, hostMemorySampler } from "./host-memory.ts";
import { field } from "@fabric/contract/wire";

/** A parsed guest job with admitted resources and verified mount grants, passed only to the local adapter. */
export interface GuestExecutionJob {
  command: string;
  args: readonly string[];
  cpus: number;
  memoryMiB: number;
  input?: GuestJob["input"];
  env?: Record<string, string> | undefined;
  cwd?: GuestJob["cwd"];
  user?: GuestJob["user"];
  backend?: GuestJob["backend"];
  root?: { image: string };
  mounts?: readonly { at: Mount["at"]; mode: "ro" | "rw"; grant: MountGrant }[];
}

/** Local adapter output, converted to a parsed contract receipt before crossing HTTP. */
export interface GuestExecutionResult {
  exitCode: number | null;
  stdout?: string;
  stderr?: string;
  signal?: string | number | null;
  backend?: GuestReceipt["backend"];
  fallback?: GuestReceipt["fallback"];
  placement?: { mode: string; guest?: {
    onlineCpus?: number | undefined;
    online?: string | undefined;
    linuxMemTotalMiB?: number | undefined;
  } };
  transfers?: readonly JobTransfer[];
  timing?: { bootMs: number | undefined; execMs: number; stopMs: number };
}

export interface GuestExecutionEvent {
  type: string;
  [field: string]: unknown;
}

export interface GuestExecutionContext {
  id: JobId;
  signal: AbortSignal;
  onEvent(event: GuestExecutionEvent): void | Promise<void>;
}

/** An error returned by the job endpoint before a stream starts. */
interface SerializedError {
  name: string;
  message: string;
  code?: unknown;
  capability?: unknown;
  reason?: unknown;
}

export interface ProviderLimits {
  maxCpus: number;
  /** Aggregate CPU allowance when it differs from the per-job limit. */
  cpuBudget?: number;
  maxMemoryMiB: number;
  /** Aggregate declared guest RAM; process jobs do not consume this budget. */
  memoryBudgetMiB?: number;
  memoryFloorMiB?: number;
  concurrency: number;
  maxSeconds: number;
  heartbeatMs?: number;
}

type JobExecutionEvent = Exclude<ContractEvent, { type: "output" }> |
  { type: "output"; stream: "stdout" | "stderr"; data: Buffer };

type SendJobEvent = (event: JobExecutionEvent) => void | Promise<void>;

type ExecuteJob = (cpus: number, context: Omit<GuestExecutionContext, "onEvent">, send: SendJobEvent,
  member: ProviderId) => Promise<ContractOutcome>;

interface WorkspaceStream {
  prepare(job: ProcessJob, id: JobId, provider: ProviderId, transfer: JobTransfer): Promise<
    (signal: AbortSignal, send: SendJobEvent) => Promise<ContractOutcome>>;
}

export interface JobMembership {
  route(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<boolean>;
  authorize(request: IncomingMessage, scope: JobScope): ProviderId | Promise<ProviderId>;
}

export const jobOutputChunkBytes = 48 * 1024;

export interface JobServerOptions {
  membership: JobMembership;
  providerId: string;
  tls: TlsOptions;
  startGuest?(job: GuestExecutionJob, context: GuestExecutionContext): GuestExecutionResult | Promise<GuestExecutionResult>;
  limits?: Partial<ProviderLimits>;
  readAvailableMemoryMiB?: () => number | undefined;
  allowOrigins?: readonly string[] | undefined;
  log?: (message: string) => void;
  host?: { name?: string; cores?: number; kernel?: { cpuLimit: number | undefined } };
  workspaceStream?: WorkspaceStream;
  /** Available local guest backends. With no adapter, this server serves only workspace jobs. */
  guestBackends?: readonly GuestReceipt["backend"][];
  roots?: GuestRoots;
  files?: { route(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<boolean> };
}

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

function serialize(error: unknown): SerializedError {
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

const bad = (message: string) => new RequestError(400, { name: "BadRequest", message });

function requestHeader(value: string | string[] | undefined) {
  if (typeof value === "string") return value;
  if (value?.length === 1 && value[0]) return value[0];
  return undefined;
}

function executionEnvironment(environment: GuestJob["env"]): GuestExecutionJob["env"] {
  if (environment === undefined) return;
  return Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined));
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

/** Why a guest job needs a native VM, or undefined. Decided before the job starts. */
export function wasmUnsupported(job: { readonly memoryMiB?: number | undefined }) {
  if (job.memoryMiB !== undefined && job.memoryMiB > wasmGuestMaximumMiB) {
    return `A wasm guest takes at most ${wasmGuestMaximumMiB} MiB and this job asked for ${job.memoryMiB} MiB`;
  }
  return undefined;
}

/** Serve only the current contract endpoints, authenticated by enrolled membership over TLS. */
export function createJobServer({ membership, providerId, startGuest, limits, allowOrigins = [], tls, log = () => {},
  host = {}, workspaceStream, guestBackends, files, roots, readAvailableMemoryMiB }: JobServerOptions) {
  if (!membership || !tls) throw new TypeError("A provider needs enrolled membership and TLS");
  const identity = parseProviderId(providerId);
  if (!identity.ok) throw new TypeError(`Invalid provider identity: ${identity.error.message}`);
  const self = identity.value;
  const guestBackend = guestBackends?.find(backend => backend.kind === "wasm") ?? guestBackends?.[0];
  const active = new Map<string, { cpus: number; memoryMiB: number; bootedAt?: number;
    controller: AbortController; member: ProviderId; cancelProof: Buffer; scope: JobScope }>();
  const config = { maxCpus: 4, maxMemoryMiB: 2048, concurrency: 1, maxSeconds: 3600, ...limits };
  config.memoryBudgetMiB ??= config.maxMemoryMiB * config.concurrency;
  if (!Number.isSafeInteger(config.memoryBudgetMiB) || config.memoryBudgetMiB < 64) {
    throw new RangeError("memoryBudgetMiB must be a safe integer of at least 64 MiB");
  }
  config.maxMemoryMiB = Math.min(config.maxMemoryMiB, config.memoryBudgetMiB);
  const memoryFloorMiB = config.memoryFloorMiB ?? defaultMemoryFloorMiB();
  if (!Number.isSafeInteger(memoryFloorMiB) || memoryFloorMiB < 0) {
    throw new RangeError("memoryFloorMiB must be a non-negative integer");
  }
  const sampleHostMemory = hostMemorySampler(readAvailableMemoryMiB);
  const hostName = host.name ?? "this host";
  const maxGuestCpus = Math.min(config.maxCpus, host.kernel?.cpuLimit ?? config.maxCpus);
  if (config.cpuBudget !== undefined && (!Number.isSafeInteger(config.cpuBudget) || config.cpuBudget < 1)) {
    throw new RangeError("cpuBudget must be a positive integer");
  }
  const cpuBudget = config.cpuBudget ?? maxGuestCpus;
  const usableCores = Math.min(host.cores ?? cpuBudget, cpuBudget);
  const maxJobCpus = Math.min(maxGuestCpus, usableCores);
  let closing = false;
  const busy = () => closing || active.size >= config.concurrency;
  const freeCores = () => busy() ? 0 : Math.max(0, usableCores - [...active.values()].reduce((sum, slot) => sum + slot.cpus, 0));
  const reservedMemoryMiB = () => [...active.values()].reduce((sum, slot) => sum + slot.memoryMiB, 0);
  const freeGuestBudgetMiB = () => closing ? 0 : Math.max(0, config.memoryBudgetMiB! - reservedMemoryMiB());

  function liveMemory() {
    const { availableMiB, at } = sampleHostMemory();
    let startingMiB = roots?.pinnedMiB() ?? 0;
    // A sample taken before boot may not account for the guest's resident pages yet.
    for (const slot of active.values()) {
      if (slot.bootedAt === undefined || slot.bootedAt >= at) startingMiB += guestWorkingSetMiB(slot.memoryMiB);
    }
    return { availableMiB, startingMiB, headroomMiB: Math.max(0, (availableMiB ?? 0) - memoryFloorMiB - startingMiB) };
  }

  const freeMemoryMiB = () => closing ? 0 : Math.min(freeGuestBudgetMiB(), liveMemory().headroomMiB);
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

  function admit(id: JobId, scope: JobScope, member: ProviderId, cancelProof: Buffer,
    requestedCpus: number | undefined, memoryMiB: number, requestedTimeout: number | undefined, retry: () => void) {
    if (busy()) {
      retry();
      throw failure(429, "Busy", `This provider runs ${config.concurrency} job(s) at a time`);
    }

    const available = freeCores();
    const cpus = requestedCpus ?? Math.min(available, maxJobCpus);
    if (cpus < 1 || cpus > available) throw failure(429, "Busy", `This provider has ${available} free cores`);
    const memory = freeGuestBudgetMiB();
    if (memoryMiB > memory) {
      retry();
      throw failure(429, "Busy", `This provider has ${memory} MiB of unreserved guest memory in its ${config.memoryBudgetMiB} MiB budget; the guest requires ${memoryMiB} MiB`);
    }
    if (scope === "guest-jobs") {
      const { availableMiB, startingMiB, headroomMiB } = liveMemory();
      const workingSetMiB = guestWorkingSetMiB(memoryMiB);
      if (headroomMiB < workingSetMiB) {
        retry();
        const hostAvailable = availableMiB === undefined ? "Unknown available host memory" : `${availableMiB} MiB available host memory`;
        throw failure(429, "Busy", `${hostAvailable}, ${memoryFloorMiB} MiB floor, ${startingMiB} MiB reserved for starting guests; this guest needs ${workingSetMiB} MiB of live headroom`);
      }
    }
    if (active.has(id)) throw failure(409, "JobActive", "This job is already active");
    const controller = new AbortController();
    const timeoutMs = Math.min(config.maxSeconds * 1000, requestedTimeout ?? Infinity);
    const timer = setTimeout(() => controller.abort(new DOMException(`Job exceeded ${timeoutMs / 1000} s`, "TimeoutError")), timeoutMs);
    // No await separates the resource checks from this reservation. A second
    // admission sees RAM held until execute finishes, including cancellation.
    active.set(id, { cpus, memoryMiB, controller, scope, member, cancelProof });
    return { cpus, controller, release: () => { clearTimeout(timer); active.delete(id); } };
  }

  function cancelOnDisconnect(response: ServerResponse, controller: AbortController) {
    const disconnect = () => {
      if (!response.writableFinished) controller.abort(new DOMException("The client disconnected", "AbortError"));
    };
    response.once("close", disconnect);
    if (response.destroyed) disconnect();
  }

  async function stageRoot(request: IncomingMessage, response: ServerResponse, id: JobId) {
    if (!roots || !guestBackends?.some(backend => backend.kind === "native-vm")) {
      throw failure(404, "NotFound", "This provider has no native-vm root storage");
    }
    const member = await membership.authorize(request, "guest-jobs");
    const parsed = parseGuestRootJson(requestHeader(request.headers[guestRootHeader]) ?? "");
    if (!parsed.ok) throw bad(`${parsed.error.path}: ${parsed.error.message}`);
    const root = parsed.value;
    const rdma = request.method === "POST" ? parseRootRdmaRequest(requestHeader(request.headers[rootRdmaHeader]) ?? "") : undefined;
    if (rdma && !rdma.ok) throw bad(`${rdma.error.path}: ${rdma.error.message}`);
    if (!rdma && (request.headers.expect !== "100-continue" || request.headers["content-type"] !== "application/octet-stream" ||
        request.headers["content-length"] !== String(root.archiveBytes))) {
      throw bad("An archive upload needs Expect: 100-continue and its exact binary Content-Length");
    }
    if (rdma && (request.headers["transfer-encoding"] || ![undefined, "0"].includes(request.headers["content-length"]))) {
      throw bad("RDMA staging does not accept an HTTP body");
    }
    if (roots.has(root.sha256)) {
      response.writeHead(204).end();
      return;
    }
    if (maxJobCpus < guestRootBuilder.cpus || config.maxMemoryMiB < guestRootBuilder.memoryMiB) {
      throw failure(409, "RootBuilderUnavailable", "A root image builder needs two vCPUs and 2048 MiB");
    }
    const { controller, release } = admit(id, "guest-jobs", member, cancellationProof(request, "guest-jobs"),
      guestRootBuilder.cpus, guestRootBuilder.memoryMiB, undefined, () => response.setHeader("retry-after", "5"));
    const { signal } = controller;
    cancelOnDisconnect(response, controller);
    try {
      const prepared = rdma?.ok
        ? await roots.stageRdma(rdma.value, root, id, member, signal, liveMemory().headroomMiB, memoryFloorMiB, frame => {
          response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
          response.write(`${JSON.stringify(frame)}\n`);
        })
        : await roots.stage(request, root, id, member, signal, () => response.writeContinue());
      if (typeof prepared === "string") throw failure(429, "RootStorageBusy", prepared);
      if (rdma) {
        const frame = "status" in prepared
          ? prepared.status === "fallback" ? { status: "fallback" } : prepared
          : { status: "ready", ...prepared };
        if (!response.headersSent) response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
        response.end(`${JSON.stringify(frame)}\n`);
      } else if ("transferMs" in prepared) {
        response.writeHead(204, { "server-timing": `root-transfer;dur=${prepared.transferMs}, root-build;dur=${prepared.buildMs}` }).end();
      }
    } catch (error) {
      if (response.headersSent && !response.destroyed) {
        response.end(`${JSON.stringify({ status: "failed", reason: serialize(error).message })}\n`);
      } else {
        if (error instanceof RootArchiveError) throw bad(error.message);
        throw error;
      }
    } finally {
      release();
    }
  }

  async function prepareRun(job: Job, id: JobId, scope: JobScope, transfer: JobTransfer, grants: string | undefined) {
    if (job.cpus !== undefined && job.cpus > maxJobCpus) throw bad(`cpus must be 1 to ${maxJobCpus}`);
    const execute = scope === "workspace-commands" ? await prepareWorkspace() : prepareGuest();
    return { cpus: job.cpus, timeoutMs: job.timeoutMs, execute,
      memoryMiB: job.isolation === "guest" ? job.memoryMiB ?? Math.min(2048, config.maxMemoryMiB) : 0 };

    async function prepareWorkspace(): Promise<ExecuteJob> {
      if (!workspaceStream || job.isolation !== "process") throw bad("This endpoint supports workspace process jobs");
      const execute = await workspaceStream.prepare(job, id, self, transfer);
      return async (cpus, { signal }, send) => {
        const started = Date.now();
        log(`job ${id} admitted: ${job.command} cpus=${cpus}`);
        const outcome = await execute(signal, send);
        log(`job ${id} finished in ${Date.now() - started} ms, status ${outcome.status}`);
        return outcome;
      };
    }

    function prepareGuest(): ExecuteJob {
      if (!startGuest || !guestBackends || !guestBackend || job.isolation !== "guest") throw bad("This endpoint supports guest jobs");
      const executeGuest = startGuest;
      const backends = guestBackends;
      const defaultBackend = guestBackend;
      if (job.where.kind === "here" || (job.where.kind === "provider" && job.where.id !== self)) {
        throw bad("Guest placement does not match the receiving provider");
      }
      const backend = job.root ? "native-vm" : job.backend;
      if (backend && !backends.some(candidate => candidate.kind === backend)) {
        throw bad(`This provider has no ${backend} backend`);
      }
      const nativeLimit = backend === "native-vm" ? nativeVmUnsupported(job) : undefined;
      if (nativeLimit) throw bad(job.root ? nativeLimit : `${nativeLimit}. Use the wasm backend`);
      const digest = job.root?.sha256;
      if (digest && !roots?.has(digest)) throw failure(409, "RootMissing", "The requested root is not prepared on this provider");
      const wasmLimit = wasmUnsupported(job);
      if (wasmLimit) {
        if (job.backend === "wasm") throw bad(`${wasmLimit}. Use the native-vm backend`);
        if (!backends.some(backend => backend.kind === "native-vm")) throw bad(`${wasmLimit}. This provider has no native-vm backend`);
        const needsWasm = nativeVmUnsupported(job);
        if (needsWasm) throw bad(`${wasmLimit}. ${needsWasm}`);
      }
      const memoryMiB = job.memoryMiB ?? Math.min(2048, config.maxMemoryMiB);
      if (memoryMiB < 64 || memoryMiB > config.maxMemoryMiB) throw bad(`memoryMiB must be 64 to ${config.maxMemoryMiB}`);
      const requestJob = { command: job.command, args: job.args ?? [], memoryMiB,
        env: executionEnvironment(job.env), input: job.input, cwd: job.cwd, user: job.user };
      const mounts = job.mounts?.length ? grantedMounts(grants, job.mounts, id) : undefined;
      return async (cpus, context, send, member) => {
        send({ type: "accepted", job: id, provider: self });
        await using root = digest ? roots?.acquire(digest, id, member) : undefined;
        if (digest && !root) throw failure(409, "RootMissing", "The requested root is no longer prepared on this provider");
        const result = await executeGuest({ ...requestJob, cpus, ...(backend && { backend }), ...(mounts && { mounts }),
          ...(root && { root: { image: root.image } }) },
          { ...context, onEvent: event => {
            if (event.type === "output" && (event.stream === "stdout" || event.stream === "stderr") && event.data instanceof Uint8Array) {
              const data = Buffer.from(event.data.buffer, event.data.byteOffset, event.data.byteLength);
              return send({ type: "output", stream: event.stream, data });
            }
            if (event.type !== "booted") return;
            const slot = active.get(id);
            if (slot) slot.bootedAt ??= performance.now();
            send({ type: "booted", backend: backends.find(backend => backend.kind === event.backend) ?? defaultBackend });
          } });
        const observed = result.placement?.guest;
        const receipt = parseReceipt({ kind: "guest", job: id, provider: { id: self, name: hostName },
          backend: result.backend ?? defaultBackend, ...(result.fallback && { fallback: result.fallback }), placement: { onlineCpus: observed?.onlineCpus, cpuList: observed?.online,
            memoryMiB: observed?.linuxMemTotalMiB }, timings: { queuedMs: 0, bootMs: result.timing?.bootMs,
            execMs: result.timing?.execMs, stopMs: result.timing?.stopMs },
          ...(root && { root: root.receipt }),
          transfers: [transfer, ...(root?.transfer ? [root.transfer] : []), ...(result.transfers ?? [])],
          decided: { provider: job.where.kind === "provider" ? "pinned" : "first-fit", backend: backend ? "pinned" : "provider-rule" } });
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
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    cors(request, response);
    if (request.method === "OPTIONS") { response.writeHead(204).end(); return; }
    const { pathname } = new URL(String(request.url), "http://provider");
    if (files && await files.route(request, response, pathname)) return;
    if (await membership.route(request, response, pathname)) return;
    const upload = /^\/v1\/guest-roots\/([^/]+)\/([\da-f-]{36})$/.exec(pathname);
    const uploadId = upload && upload[1] === self ? parseJobId(upload[2]) : undefined;
    if ((request.method === "PUT" || request.method === "POST") && uploadId?.ok) return stageRoot(request, response, uploadId.value);
    const typedPath = /^\/v1\/(jobs|guest-jobs)\/([^/]+)\/([\da-f-]{36})$/.exec(pathname);
    const typedId = typedPath?.[2] === self ? parseJobId(typedPath[3]) : undefined;
    const scope: JobScope = typedPath?.[1] === "jobs" ? "workspace-commands" : "guest-jobs";
    const enabled = scope === "workspace-commands" ? workspaceStream : startGuest && guestBackends && guestBackend;
    if (!typedId?.ok || !enabled) throw failure(404, "NotFound", `${request.method} ${pathname} is not an endpoint`);
    const id = typedId.value;
    if (request.method === "DELETE") {
      const job = active.get(id);
      const matchesAdmission = job?.scope === scope && job.cancelProof &&
        timingSafeEqual(job.cancelProof, cancellationProof(request, scope));
      if (!matchesAdmission) {
        const member = await membership.authorize(request, scope);
        if (job && (job.member !== member || job.scope !== scope)) {
          throw failure(403, "Forbidden", "This grant does not own the job");
        }
      }
      job?.controller.abort(new DOMException("The client cancelled the job", "AbortError"));
      response.writeHead(204).end();
      return;
    }
    if (request.method !== "POST") {
      throw failure(404, "NotFound", `${request.method} ${pathname} is not an endpoint`);
    }

    const transfer: JobTransfer = { kind: "job", protocol: "tls", links: [socketTransferLink(request.socket, "receiver")] };
    await membership.authorize(request, scope);
    const body = await readBody(request);
    let source;
    try { source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body); }
    catch { throw bad("Expected UTF-8 JSON"); }
    const parsed = parseJobJson(source);
    if (!parsed.ok) throw bad(`${parsed.error.path}: ${parsed.error.message}`);
    const run = await prepareRun(parsed.value, id, scope, transfer, requestHeader(request.headers["x-fabric-mount-grants"]));
    const member = await membership.authorize(request, scope);
    const { cpus, controller, release } = admit(id, scope, member, cancellationProof(request, scope),
      run.cpus, run.memoryMiB, run.timeoutMs, () => response.setHeader("retry-after", "5"));
    const { signal } = controller;
    let heartbeat, outcome;

    cancelOnDisconnect(response, controller);
    const started = Date.now();
    let streamIncomplete = false;
    let draining: Promise<void> | undefined;
    const writeEvent = (event: ContractEvent) => response.write(`${JSON.stringify(event)}\n`);
    const send: SendJobEvent = event => {
      if (streamIncomplete || response.writableEnded || response.destroyed) return;
      if (event.type !== "output") { writeEvent(event); return; }
      let blocked = false;
      for (let offset = 0; offset < event.data.length; offset += jobOutputChunkBytes) {
        const base64 = event.data.subarray(offset, offset + jobOutputChunkBytes).toString("base64");
        if (!writeEvent({ type: "output", stream: event.stream, chunk: { base64 } })) blocked = true;
      }
      if (!blocked) return;
      draining ??= once(response, "drain", { signal }).then(() => {}, () => { streamIncomplete = true; })
        .finally(() => { draining = undefined; });
      return draining;
    };
    try {
      signal.throwIfAborted();
      response.setHeader("content-type", "application/x-ndjson");
      response.setHeader("cache-control", "no-store");
      response.setHeader("x-content-type-options", "nosniff");
      if (scope === "guest-jobs") heartbeat = setInterval(() => { if (!response.destroyed) response.write("\n"); }, config.heartbeatMs ?? 15_000);
      outcome = await run.execute(cpus, { id, signal }, send, member);
    } catch (error) {
      if (!response.headersSent) throw error;
      if (scope === "workspace-commands") { response.destroy(); return; }
      outcome = { status: "lost", provider: self, reason: serialize(error).message || "The guest run failed" };
      log(`job ${id} failed after ${Date.now() - started} ms: ${field(error, "name")}: ${field(error, "message")}`);
    } finally {
      clearInterval(heartbeat);
      release();
    }
    if (streamIncomplete) response.destroy();
    else if (!response.destroyed) response.end(`${JSON.stringify(outcome)}\n`);
  }

  const listener = (request: IncomingMessage, response: ServerResponse) => handle(request, response).catch(error => {
    if (response.destroyed) return;
    if (response.headersSent) { response.end(); return; }
    const rejection = error instanceof RequestError || error instanceof MembershipError;
    if (rejection && (request.url?.startsWith("/v1/guest-jobs/") || request.url?.startsWith("/v1/guest-roots/"))) {
      reply(response, error.status, { status: "refused", reason: { kind: "no-fit", providers: [
        { name: hostName, state: "ready", why: error.message },
      ] } });
    } else reply(response, rejection ? error.status : 500, { error: error instanceof RequestError ? error.error : serialize(error) });
  });
  const server = createHttpsServer(tls, listener);
  server.on("checkContinue", (request, response) => {
    if (request.url?.startsWith("/v1/guest-roots/")) listener(request, response);
    else { response.writeContinue(); listener(request, response); }
  });
  const cancelJobs = () => {
    closing = true;
    for (const { controller } of active.values()) {
      controller.abort(new DOMException("Provider is shutting down", "AbortError"));
    }
  };
  return Object.assign(server, { active, cancelJobs, freeCores, freeMemoryMiB, freeGuestBudgetMiB, reservedMemoryMiB,
    freeSlots: () => closing ? 0 : config.concurrency - active.size });
}
