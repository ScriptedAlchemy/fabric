import type { IncomingMessage, ServerResponse } from "node:http";
import { addAbortListener } from "node:events";
import type { ServerOptions as TlsOptions } from "node:https";
import { createServer as createHttpsServer } from "node:https";
import { TLSSocket } from "node:tls";

import type { JobScope } from "@fabric/contract/membership";
import { tlsPeerId } from "@fabric/contract/membership-tls";
import { MembershipError } from "./membership-store.ts";
import { membershipResponse } from "./membership-service.ts";
import { captureOutput, guestArchitecture, guestPlatform, guestRootBuilder, guestRootHeader, isImageRoot, parseJobRootJson, parseJobId,
  parseProviderId, parseReceipt, parseRootRdmaRequest, rootRdmaHeader } from "@fabric/contract";
import type { GuestJob, Job, JobTransfer, Mount, MountGrant } from "@fabric/contract";
import { nativeVmMinimumMiB, wasmCpuStateLimit, wasmCpuStateRefusal, wasmGuestMaximumMiB } from "@fabric/contract/membership";
import { encodePeerJobInputReply, encodePeerJobPieces, encodePeerJobReply, jobInputError, jobInputWindowBytes, parsePeerJobInput, parsePeerJobStart, peerBulkBytes, peerJobControl, peerJobPieceBytes,
  peerJobPieces, peerOperation } from "@fabric/contract/peer";
import type { PeerJobPiece, PeerJobRecord, PeerJobWriter } from "@fabric/contract/peer";
import type { PeerCommandHeader, PeerReply, PeerSession } from "@fabric/peer";
import type { GuestReceipt, JobEvent as ContractEvent, JobId, JobOutcome as ContractOutcome, ProcessJob, ProviderId, Sha256 } from "@fabric/contract";
import { RootArchiveError } from "@fabric/guest/root-image";
import { directNetworkMountConflict, directNetworkResolverPath } from "@fabric/guest/native-job";
import type { GuestRootImage, GuestRoots } from "./guest-roots.ts";
import { imageFilePath } from "./image-layer-store.ts";
import { ImageFetchError } from "./image-registry.ts";
import { releaseWorkDisk, WorkDiskRefused, WorkDiskUnsupported } from "@fabric/guest/work-disk";
import type { GuestMemory } from "@fabric/guest/native-job";
import type { WorkDisk } from "@fabric/guest/work-disk";
import { pausableClock } from "@fabric/guest/pausable-clock";
import type { PausableClock } from "@fabric/guest/pausable-clock";
import { hostMemoryLimitMiB } from "./memory-budget.ts";
import { defaultMemoryFloorMiB, readHostAvailableMemoryMiB } from "./host-memory.ts";
import { field } from "@fabric/contract/wire";
import { spanStreams } from "./span-streams.ts";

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
  network?: GuestJob["network"];
  workspaceEdits?: GuestJob["workspaceEdits"];
  workspaceChanges?: GuestJob["workspaceChanges"];
  workspaceOverlay?: GuestJob["workspaceOverlay"];
  machineStore?: GuestJob["machineStore"];
  root?: { image: string; sha256: Sha256 };
  /** The project of a standing job, and the enrolled member that sent it. Their jobs share a guest with no others. */
  standing?: { project: string; submitter: ProviderId };
  /** The native VM's disk, allocated before the job was admitted. The adapter that boots the VM takes it over. */
  workDisk?: WorkDisk;
  mounts?: readonly (Omit<Mount, "export"> & { grant: MountGrant })[];
}

/** Local adapter output, converted to a parsed contract receipt before it leaves the provider. */
export interface GuestExecutionResult {
  exitCode: number | null;
  stdout?: string;
  stderr?: string;
  truncated?: { stdout: boolean; stderr: boolean };
  signal?: string | number | null;
  backend?: GuestReceipt["backend"];
  fallback?: GuestReceipt["fallback"];
  placement?: { mode: string; guest?: {
    onlineCpus?: number | undefined;
    online?: string | undefined;
    linuxMemTotalMiB?: number | undefined;
  } };
  transfers?: readonly JobTransfer[];
  filesystem?: GuestReceipt["filesystem"];
  timing?: { bootMs: number | undefined; execMs: number; stopMs: number };
}

export interface GuestExecutionEvent {
  type: string;
  [field: string]: unknown;
}

export interface GuestExecutionContext {
  span?: true;
  id: JobId;
  signal: AbortSignal;
  onStdin?: (writer: PeerJobWriter) => void;
  onResidentMemory?: (read: () => GuestMemory | undefined) => void;
  onEvent(event: GuestExecutionEvent): void | Promise<void>;
}

/** Why a request or job submission was refused. */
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
  /** Aggregate guest RAM that admission holds; process jobs do not consume this budget. */
  memoryBudgetMiB?: number;
  memoryFloorMiB?: number;
  concurrency: number;
  maxSeconds: number;
}

type SendJobEvent = (event: ContractEvent) => void | Promise<void>;

type SpanStreams = ReturnType<ReturnType<typeof spanStreams>["add"]>;

type ExecuteJob = (cpus: number, context: Omit<GuestExecutionContext, "onEvent">, send: SendJobEvent,
  root?: GuestRootImage, workDisk?: WorkDisk, span?: SpanStreams) => Promise<ContractOutcome>;

interface WorkspaceStream {
  prepare(job: ProcessJob, id: JobId, provider: ProviderId, transfer: JobTransfer): Promise<
    (signal: AbortSignal, send: SendJobEvent) => Promise<ContractOutcome>>;
}

/** Guests may reserve this many times the host's cores while it measures idle ones. */
const cpuOvercommit = 2;
/** Longer than the ten seconds of readings behind an idle measurement. */
const cpuSettleMs = 15_000;

/** Guests may declare this many times the memory budget while their measured use leaves room. */
const memoryOvercommit = 2;
/** A guest counts in full until it has been measured this long, then by its peak over the same span. */
const memoryWindowMs = 300_000;
/** A measurement older than this no longer describes a guest, which counts in full again. */
const memoryStaleMs = 5_000;
/** Room kept above a guest's recent peak. */
const guestHeadroomMiB = (declaredMiB: number) => Math.max(2048, Math.ceil(declaredMiB / 4));

export interface Slot {
  cpus: number;
  admittedAt: number;
  memoryMiB: number;
  /** Admitted on memory that another guest had declared but was not using. */
  borrowed: boolean;
  memory?: () => GuestMemory | undefined;
  /** Unbroken readings: when they began, the latest, and the falling peaks of the last window. */
  use?: { since: number; at: number; peaks: { at: number; mib: number }[] };
  /** When the provider ended this guest because the host ran short. */
  endedAt?: number;
  /** The job's deadline runs on it. */
  clock: PausableClock;
  controller: AbortController;
  member: ProviderId;
  scope: JobScope;
}

export interface JobMembership {
  admissionRefusal?(): string | undefined;
  route(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<boolean>;
  /** The member a grant names. `peer` is the caller's TLS identity when it presented one. */
  authorize(peer: ProviderId | undefined, token: string, scope: JobScope): ProviderId | Promise<ProviderId>;
}

/** What a provider's jobs hold of its machine. */
export interface HeldResources {
  readonly jobs: number;
  readonly cpus: number;
  /** Guest memory that admission holds: measured use once it is known, and what the guest declared before that. */
  readonly memoryMiB: number;
  readonly declaredMiB: number;
  /** The part of each that is not resident yet, so the host still counts it as available. */
  readonly growthMiB: number;
  readonly declaredGrowthMiB: number;
}

export const nothingHeld: HeldResources = { jobs: 0, cpus: 0, memoryMiB: 0, declaredMiB: 0, growthMiB: 0, declaredGrowthMiB: 0 };

export function addHeld(a: HeldResources, b: HeldResources): HeldResources {
  return { jobs: a.jobs + b.jobs, cpus: a.cpus + b.cpus, memoryMiB: a.memoryMiB + b.memoryMiB, declaredMiB: a.declaredMiB + b.declaredMiB,
    growthMiB: a.growthMiB + b.growthMiB, declaredGrowthMiB: a.declaredGrowthMiB + b.declaredGrowthMiB };
}

export interface JobServerOptions {
  membership: JobMembership;
  providerId: string;
  tls: TlsOptions;
  startGuest?(job: GuestExecutionJob, context: GuestExecutionContext): GuestExecutionResult | Promise<GuestExecutionResult>;
  limits?: Partial<ProviderLimits>;
  /** Cores the host measured idle over its recent past. Without it, guests share only unreserved cores. */
  idleCores?: () => number;
  /** What older builds of this provider still hold while they finish their jobs. */
  heldElsewhere?: () => HeldResources;
  protectedMemoryMiB?: () => { current: number; peak: number };
  admissionLog?: (message: string) => void;
  readAvailableMemoryMiB?: () => number | undefined;
  log?: (message: string) => void;
  host?: { name?: string; cores?: number; kernel?: { cpuLimit: number | undefined } };
  workspaceStream?: WorkspaceStream;
  /** Available local guest backends. With no adapter, this server serves only workspace jobs. */
  guestBackends?: readonly GuestReceipt["backend"][];
  allowGuestNetwork?: boolean;
  nativeDirectNetwork?: boolean;
  nativeDirectNetworkReason?: string;
  roots?: GuestRoots;
  /** Allocates the disk of each guest job that runs in a native VM, before the job is admitted. */
  workDisks?: { allocate(signal: AbortSignal): Promise<WorkDisk> };
  files?: { route(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<boolean> };
  connectSpanPeer?(peer: ProviderId, signal: AbortSignal): Promise<PeerSession>;
}

class RequestError extends Error {
  declare status: number;
  declare error: SerializedError;

  constructor(status: number, error: SerializedError) {
    super(error.message);
    this.status = status;
    this.error = error;
  }
}

function serialize(error: unknown): SerializedError {
  const name = field(error, "name");
  const code = field(error, "code");
  const capability = field(error, "capability");
  return { name: typeof name === "string" ? name : "Error", message: String(field(error, "message") ?? error),
    ...(code !== undefined && { code }),
    ...(capability !== undefined && { capability, reason: field(error, "reason") }) };
}

/** How a failed request answers: an expected refusal keeps its status, anything else is a 500. */
function refusal(error: unknown) {
  const expected = error instanceof RequestError || error instanceof MembershipError;
  return { expected, status: expected ? error.status : 500, error: error instanceof RequestError ? error.error : serialize(error) };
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

function grantedMounts(grants: readonly MountGrant[], mounts: readonly Mount[], job: JobId) {
  if (!grants.length) throw bad("A guest mount needs a grant from the exporting provider");
  if (grants.length !== mounts.length) throw bad("Each guest mount needs its own grant");
  return mounts.map(({ export: name, ...mount }, index) => {
    const grant = grants[index]!;
    if (grant.export !== name || grant.mode !== mount.mode || grant.job !== job || grant.snapshot !== mount.snapshot) {
      throw bad("The mount grant does not match this guest job");
    }
    return { ...mount, grant };
  });
}

function requestPeer(request: IncomingMessage) {
  const peer = request.socket instanceof TLSSocket ? tlsPeerId(request.socket) : undefined;
  if (!peer) return undefined;
  const parsed = parseProviderId(peer);
  return parsed.ok ? parsed.value : undefined;
}

const bearer = (request: IncomingMessage) => /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "")?.[1] ?? "";

function jobStdin(job: AbortSignal) {
  const closed = new AbortController();
  const signal = AbortSignal.any([job, closed.signal]);
  const writer = Promise.withResolvers<PeerJobWriter>();
  let queuedBytes = 0, next = 1, ended = false;
  return {
    attach: writer.resolve,
    close: () => closed.abort(jobInputError("JobStdinClosed")),
    async accept(input: ReturnType<typeof parsePeerJobInput>): Promise<PeerReply> {
      if (!input.ok) return { body: encodePeerJobInputReply("InvalidJobInput") };
      if (ended || signal.aborted) return { body: encodePeerJobInputReply("JobStdinClosed") };
      const packet = input.value;
      if (packet.sequence !== next) return { body: encodePeerJobInputReply("InvalidJobInput") };
      const bytes = "data" in packet ? packet.data.length : 0;
      if (queuedBytes + bytes > jobInputWindowBytes) return { body: encodePeerJobInputReply("JobStdinWindowFull") };
      queuedBytes += bytes;
      next++;
      ended = "end" in packet;
      const stopped = Promise.withResolvers<never>();
      using listener = addAbortListener(signal, () => stopped.reject(signal.reason));
      try {
        await Promise.race([stopped.promise, writer.promise.then(writer => {
          signal.throwIfAborted();
          return "data" in packet ? writer.write(packet.data) : writer.end();
        })]);
        signal.throwIfAborted();
        return {};
      } catch {
        closed.abort(jobInputError("JobStdinClosed"));
        return { body: encodePeerJobInputReply("JobStdinClosed") };
      } finally {
        queuedBytes -= bytes;
      }
    },
  };
}

/** Queued records past this wait for the submitter to acknowledge earlier ones. */
const queuedRecordBytes = 4 * peerBulkBytes;

type QueuedPiece = { piece: PeerJobPiece; output?: "stdout" | "stderr" };

/** Name the output a stopped job's submitter never took, where the outcome can carry it. */
function withUndelivered(outcome: ContractOutcome, undelivered: { stdout: number; stderr: number }): ContractOutcome {
  if (!undelivered.stdout && !undelivered.stderr) return outcome;
  if (outcome.status === "done" || outcome.status === "killed") return { ...outcome, receipt: { ...outcome.receipt, undelivered } };
  if (outcome.status !== "lost") return outcome;
  return { ...outcome, reason: `${outcome.reason}. The submitter had not taken ${undelivered.stdout} bytes of stdout and ` +
    `${undelivered.stderr} bytes of stderr when the job stopped, and the provider dropped them` };
}

/**
 * Sends one job's records to its submitter in order, batching what queues while a batch is unacknowledged. Once the
 * job has stopped, its outcome does not wait for the submitter to take earlier output: that output is dropped and the
 * outcome says how much.
 */
function jobRecordSender(session: PeerSession, submitterStream: number, job: AbortSignal, lost: (error: unknown) => void) {
  let stream = session.frames.newStream();
  let abandon = new AbortController();
  let queue: QueuedPiece[] = [];
  let unacknowledged: QueuedPiece[] = [];
  let queued = 0;
  let flushing: Promise<void> | undefined;
  let failed = false;

  async function flush() {
    while (queue.length) {
      const batch: QueuedPiece[] = [];
      let size = 0;
      while (queue.length && size + peerJobPieceBytes(queue[0]!.piece) <= peerBulkBytes) {
        const item = queue.shift()!;
        size += peerJobPieceBytes(item.piece);
        batch.push(item);
      }
      queued -= size;
      unacknowledged = batch;
      await call(encodePeerJobPieces(batch.map(({ piece }) => piece)));
      unacknowledged = [];
    }
  }

  function call(body: Uint8Array) {
    return session.frames.exchange({ operation: peerOperation.jobEvent, stream, handle: submitterStream, body },
      AbortSignal.any([session.frames.signal, abandon.signal]));
  }

  function drain() {
    flushing ??= flush().catch(error => {
      if (abandon.signal.aborted && !session.frames.signal.aborted) return;
      failed = true;
      queue.length = 0;
      lost(error);
    }).finally(() => { flushing = undefined; });
    return flushing;
  }

  function enqueue(record: PeerJobRecord) {
    for (const piece of peerJobPieces(record)) {
      queue.push({ piece, ...(record.kind === "output" && { output: record.stream }) });
      queued += peerJobPieceBytes(piece);
    }
  }

  /** Reset the call holding unacknowledged output and drop queued output, keeping events. */
  async function abandonOutput() {
    const undelivered = { stdout: 0, stderr: 0 };
    for (const { piece, output } of [...unacknowledged, ...queue]) if (output) undelivered[output] += piece.body.byteLength;
    if (flushing) {
      abandon.abort(new Error("The job stopped before its submitter took this output"));
      await flushing;
      // The submitter left meanwhile, so there is nobody to send the rest to.
      if (session.frames.signal.aborted) return undelivered;
      // The submitter's side of a reset stream stays cancelled while its handler runs, so the rest goes on a new one.
      stream = session.frames.newStream();
      abandon = new AbortController();
    }
    queue = queue.filter(item => !item.output);
    queued = queue.reduce((sum, item) => sum + peerJobPieceBytes(item.piece), 0);
    return undelivered;
  }

  return {
    send(event: ContractEvent) {
      if (failed) return;
      // The adapter may reuse its output buffer once this returns.
      enqueue(event.type === "output" ? { kind: "output", stream: event.stream, data: Buffer.from(event.data) } : { kind: "event", event });
      const sending = drain();
      if (queued <= queuedRecordBytes) return undefined;
      // A stopped job does not wait for its submitter.
      return new Promise<void>(resolve => {
        const stopped = addAbortListener(job, () => resolve());
        void sending.then(() => {
          stopped[Symbol.dispose]();
          resolve();
        });
      });
    },
    async finish(outcome: ContractOutcome) {
      if (failed) return;
      if (job.aborted) outcome = withUndelivered(outcome, await abandonOutput());
      if (failed || session.frames.signal.aborted) return;
      enqueue({ kind: "outcome", outcome });
      while (queue.length || flushing) await drain();
    },
  };
}

const failure = (status: number, name: string, message: string) => new RequestError(status, { name, message });

/** Why a guest job needs the Wasm guest even where native-vm is ready, or undefined. Decided before the job starts. */
export function nativeVmUnsupported(job: { readonly memoryMiB?: number | undefined }) {
  if (job.memoryMiB !== undefined && job.memoryMiB < nativeVmMinimumMiB) {
    return `A native-vm guest needs at least ${nativeVmMinimumMiB} MiB and this job asked for ${job.memoryMiB} MiB`;
  }
  return undefined;
}

/** Why a guest job needs a native VM, or undefined. Decided before the job starts. */
export function wasmUnsupported(job: { readonly memoryMiB?: number | undefined; readonly cpus?: number | undefined }) {
  if (job.memoryMiB !== undefined && job.memoryMiB > wasmGuestMaximumMiB) {
    return `A wasm guest takes at most ${wasmGuestMaximumMiB} MiB and this job asked for ${job.memoryMiB} MiB`;
  }
  return job.cpus === undefined || job.memoryMiB === undefined ? undefined : wasmCpuStateRefusal(job.cpus, job.memoryMiB);
}

/** Serve the provider's TLS routes and its peer job calls, authenticated by enrolled membership. */
export function createJobServer({ membership, providerId, startGuest, limits, tls, log = () => {},
  host = {}, workspaceStream, guestBackends, allowGuestNetwork, nativeDirectNetwork, nativeDirectNetworkReason,
  files, roots, workDisks, readAvailableMemoryMiB, idleCores, protectedMemoryMiB, admissionLog, connectSpanPeer,
  heldElsewhere = () => nothingHeld }: JobServerOptions) {
  if (!membership || !tls) throw new TypeError("A provider needs enrolled membership and TLS");
  const identity = parseProviderId(providerId);
  if (!identity.ok) throw new TypeError(`Invalid provider identity: ${identity.error.message}`);
  const self = identity.value;
  const spans = connectSpanPeer && spanStreams(self, connectSpanPeer);
  const architecture = guestArchitecture(process.arch);
  const guestBackend = guestBackends?.find(backend => backend.kind === "wasm") ?? guestBackends?.[0];
  const active = new Map<string, Slot>();
  const peerJobs = new WeakMap<PeerSession, Map<number, { controller: AbortController; input?: ReturnType<typeof jobStdin>;
    settled?: Promise<void> }>>();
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
  const hostName = host.name ?? "this host";
  const maxGuestCpus = Math.min(config.maxCpus, host.kernel?.cpuLimit ?? config.maxCpus);
  if (config.cpuBudget !== undefined && (!Number.isSafeInteger(config.cpuBudget) || config.cpuBudget < 1)) {
    throw new RangeError("cpuBudget must be a positive integer");
  }
  const cpuBudget = config.cpuBudget ?? maxGuestCpus;
  const usableCores = Math.min(host.cores ?? cpuBudget, cpuBudget);
  const maxJobCpus = Math.min(maxGuestCpus, usableCores);
  let closing = false;
  const usedSlots = () => active.size + heldElsewhere().jobs;
  const busy = () => closing || usedSlots() >= config.concurrency;
  /**
   * Unreserved cores, or the cores measured idle when guests leave more of their reservation unused.
   * Reservations never pass `cpuOvercommit` times the cores, and a new guest counts in full until its
   * load has reached the measurement. A Span member may take all that is left of `cpuOvercommit`, because it stays for
   * hours whatever runs beside it, and its replacement has to start before it ends. Host pressure still stops admission.
   */
  function freeCores(spanMember = false) {
    if (busy()) return 0;
    let reserved = heldElsewhere().cpus, starting = 0;
    for (const { cpus, admittedAt } of active.values()) {
      reserved += cpus;
      if (performance.now() - admittedAt < cpuSettleMs) starting += cpus;
    }
    if (spanMember) return Math.max(0, cpuOvercommit * usableCores - reserved);
    const idle = Math.min(idleCores?.() ?? 0, usableCores) - starting;
    return Math.max(0, usableCores - reserved, Math.min(cpuOvercommit * usableCores - reserved, idle));
  }
  /** What admission holds for a guest: its recent peak and headroom, or all it declared without a full window of readings. */
  function heldMiB({ memoryMiB, use }: Slot) {
    const now = performance.now();
    if (!use || now - use.at > memoryStaleMs || now - use.since < memoryWindowMs) return memoryMiB;
    return Math.min(memoryMiB, use.peaks[0]!.mib + guestHeadroomMiB(memoryMiB));
  }
  /** What this process's own jobs hold. */
  function held(): HeldResources {
    // Only credit resident pages against a fresh availability sample. An unknown
    // footprint keeps the entire reservation, including after the guest boots.
    const pinnedMiB = roots?.pinnedMiB() ?? 0;
    let sum: HeldResources = { ...nothingHeld, growthMiB: pinnedMiB, declaredGrowthMiB: pinnedMiB };
    for (const slot of active.values()) {
      const resident = slot.memory?.()?.residentMiB ?? 0, memoryMiB = heldMiB(slot);
      sum = addHeld(sum, { jobs: 1, cpus: slot.cpus, memoryMiB, declaredMiB: slot.memoryMiB,
        growthMiB: Math.max(0, memoryMiB - resident), declaredGrowthMiB: Math.max(0, slot.memoryMiB - resident) });
    }
    return sum;
  }
  const allHeld = () => addHeld(held(), heldElsewhere());
  const reservedMemoryMiB = () => allHeld().declaredMiB;
  const heldMemoryMiB = () => allHeld().memoryMiB;
  const hostLimit = hostMemoryLimitMiB();
  const remainingBudget = () => closing ? 0 : Math.max(0, Math.min(config.memoryBudgetMiB! - heldMemoryMiB(),
    memoryOvercommit * config.memoryBudgetMiB! - reservedMemoryMiB()));
  const availableMemory = readAvailableMemoryMiB ?? readHostAvailableMemoryMiB;

  function liveMemory() {
    const { memoryMiB, declaredMiB, growthMiB, declaredGrowthMiB } = allHeld();
    const availableMiB = availableMemory();
    const gpu = protectedMemoryMiB?.();
    const gpuGrowthMiB = gpu ? Math.max(0, gpu.peak - gpu.current) : 0;
    const headroom = (growth: number, guests: number) => {
      const live = (availableMiB !== undefined && Number.isSafeInteger(availableMiB) ? availableMiB : 0) - growth - gpuGrowthMiB;
      return (gpu ? Math.min(live, hostLimit - gpu.peak - guests) : live) - memoryFloorMiB;
    };
    return { availableMiB, growthMiB: growthMiB + gpuGrowthMiB, protectedMiB: gpu?.peak, headroomMiB: Math.max(0, headroom(growthMiB, memoryMiB)),
      /** Headroom if every guest grew to all it declared. A guest that needs more than this borrows. */
      declaredHeadroomMiB: Math.min(config.memoryBudgetMiB! - declaredMiB, headroom(declaredGrowthMiB, declaredMiB)) };
  }

  /**
   * Measure each guest, and end the newest borrower when the host falls below half its memory floor.
   * The next one goes only after the last has given its memory back or had five seconds to do so.
   * A guest whose whole declaration fitted when it was admitted is never ended here.
   */
  function watchMemory() {
    const now = performance.now();
    for (const slot of active.values()) {
      const memory = slot.memory?.();
      if (!memory) { delete slot.use; continue; }
      // Pages the host swapped out still belong to the guest and come back when it touches them.
      const mib = memory.residentMiB + memory.swappedMiB;
      if (!slot.use || now - slot.use.at > memoryStaleMs) slot.use = { since: now, at: now, peaks: [] };
      const { peaks } = slot.use;
      slot.use.at = now;
      while (peaks.length && peaks.at(-1)!.mib <= mib) peaks.pop();
      peaks.push({ at: now, mib });
      while (now - peaks[0]!.at > memoryWindowMs) peaks.shift();
    }
    const borrowers = [...active].filter(([, slot]) => slot.borrowed);
    if (!borrowers.length) return;
    const { availableMiB, declaredHeadroomMiB } = liveMemory();
    // Enough guests have left that every declaration fits again.
    if (declaredHeadroomMiB >= 0) for (const [, slot] of borrowers) slot.borrowed = false;
    if (declaredHeadroomMiB >= 0 || availableMiB === undefined || availableMiB >= memoryFloorMiB / 2) return;
    if (borrowers.some(([, { endedAt }]) => endedAt !== undefined && now - endedAt < 5_000)) return;
    const newest = borrowers.findLast(([, slot]) => !slot.controller.signal.aborted);
    if (!newest) return;
    const [id, slot] = newest;
    slot.endedAt = now;
    const reason = `The provider ended this guest because its host had ${availableMiB} MiB of memory left. ` +
      "It was the newest guest running on memory that others had declared but not used";
    log(`job ${id}: ${reason}`);
    slot.controller.abort(new DOMException(reason, "HostMemoryShort"));
  }

  function memoryOffer() {
    const remaining = remainingBudget();
    const { availableMiB, headroomMiB } = liveMemory();
    const freeMemoryMiB = Math.min(remaining, headroomMiB);
    return { freeMemoryMiB, freeGuestBudgetMiB: remaining,
      ...(availableMiB !== undefined && Number.isSafeInteger(availableMiB) && availableMiB >= 0 && { hostAvailableMiB: availableMiB }) };
  }
  const freeMemoryMiB = () => memoryOffer().freeMemoryMiB;
  function admit(id: JobId, scope: JobScope, member: ProviderId,
    requestedCpus: number | undefined, memoryMiB: number, requestedTimeout: number | undefined, retry = () => {},
    cpuLimit = maxJobCpus, spanMember = false) {
    const reason = membership.admissionRefusal?.();
    if (reason || busy()) {
      retry();
      throw failure(429, "Busy", reason ?? `This provider runs ${config.concurrency} job(s) at a time`);
    }

    const available = freeCores(spanMember);
    const cpus = requestedCpus ?? Math.min(available, cpuLimit);
    if (cpus < 1 || cpus > available) throw failure(429, "Busy", `This provider has ${available} free cores`);
    const memory = remainingBudget();
    if (memoryMiB > memory) {
      retry();
      throw failure(429, "Busy", `This provider has ${memory} MiB of unreserved guest memory in its ${config.memoryBudgetMiB} MiB budget; the guest requires ${memoryMiB} MiB`);
    }
    let borrowed = false;
    if (scope === "guest-jobs") {
      const { availableMiB, growthMiB, headroomMiB, declaredHeadroomMiB, protectedMiB } = liveMemory();
      borrowed = memoryMiB > declaredHeadroomMiB;
      admissionLog?.(`guest ${id} ${headroomMiB < memoryMiB ? "refused" : "fits"} requested=${memoryMiB}MiB` +
        ` reserved=${reservedMemoryMiB()}MiB held=${heldMemoryMiB()}MiB available=${availableMiB ?? "unknown"}MiB growth=${growthMiB}MiB` +
        ` protected=${protectedMiB ?? 0}MiB headroom=${headroomMiB}MiB${borrowed ? " borrows" : ""}`);
      if (headroomMiB < memoryMiB) {
        retry();
        const hostAvailable = availableMiB === undefined ? "Unknown available host memory" : `${availableMiB} MiB available host memory`;
        const gpu = protectedMiB === undefined ? "" : `, ${protectedMiB} MiB protected for GPU compute`;
        throw failure(429, "Busy", `${hostAvailable}, ${memoryFloorMiB} MiB floor${gpu}, ${growthMiB} MiB reserved for growth; this guest needs ${memoryMiB} MiB of live headroom`);
      }
    }
    if (active.has(id)) throw failure(409, "JobActive", "This job is already active");
    const controller = new AbortController();
    const timeoutMs = Math.min(config.maxSeconds * 1000, requestedTimeout ?? Infinity);
    let deadlinePassed = false;
    const clock = pausableClock();
    const clearDeadline = clock.timeout(() => {
      deadlinePassed = true;
      controller.abort(new DOMException(`Job exceeded ${timeoutMs / 1000} s`, "TimeoutError"));
    }, timeoutMs);
    // No await separates the resource checks from this reservation. A second
    // admission sees RAM held until execute finishes, including cancellation.
    active.set(id, { cpus, admittedAt: performance.now(), memoryMiB, borrowed, clock, controller, scope, member });
    return { cpus, controller, timeoutMs, deadlinePassed: () => deadlinePassed, release: () => { clearDeadline(); active.delete(id); } };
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
    const member = await membership.authorize(requestPeer(request), bearer(request), "guest-jobs");
    const parsed = parseJobRootJson(requestHeader(request.headers[guestRootHeader]) ?? "");
    if (!parsed.ok) throw bad(`${parsed.error.path}: ${parsed.error.message}`);
    const root = parsed.value;
    const image = isImageRoot(root) ? root : undefined;
    const rdma = request.method === "POST" && !image ? parseRootRdmaRequest(requestHeader(request.headers[rootRdmaHeader]) ?? "") : undefined;
    if (rdma && !rdma.ok) throw bad(`${rdma.error.path}: ${rdma.error.message}`);
    if (image && request.method !== "POST") throw bad("A provider fetches an image itself. Name it with POST");
    if (!rdma && !isImageRoot(root) && (request.headers.expect !== "100-continue" || request.headers["content-type"] !== "application/octet-stream" ||
        request.headers["content-length"] !== String(root.archiveBytes))) {
      throw bad("An archive upload needs Expect: 100-continue and its exact binary Content-Length");
    }
    if (request.method === "POST" && (request.headers["transfer-encoding"] || ![undefined, "0"].includes(request.headers["content-length"]))) {
      throw bad(`${image ? "Image" : "RDMA"} staging does not accept an HTTP body`);
    }
    if (image ? roots.hold(root.sha256, id, member) : roots.has(root.sha256)) {
      response.writeHead(204).end();
      return;
    }
    if (maxJobCpus < guestRootBuilder.cpus || config.maxMemoryMiB < guestRootBuilder.memoryMiB) {
      throw failure(409, "RootBuilderUnavailable", "A root image builder needs two vCPUs and 2048 MiB");
    }
    const { controller, release } = admit(id, "guest-jobs", member, guestRootBuilder.cpus, guestRootBuilder.memoryMiB,
      undefined, () => response.setHeader("retry-after", "5"));
    const { signal } = controller;
    cancelOnDisconnect(response, controller);
    try {
      if (isImageRoot(root)) {
        const fetched = await roots.stageImage(root, id, member, signal);
        if (typeof fetched === "string") throw failure(429, "RootStorageBusy", fetched);
        membershipResponse(response, 200, fetched);
        return;
      }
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
        if (error instanceof ImageFetchError) throw failure(502, "ImageFetchFailed", error.message);
        throw error;
      }
    } finally {
      release();
    }
  }

  async function prepareRun(job: Job, id: JobId, submitter: ProviderId, scope: JobScope, transfer: JobTransfer, grants: readonly MountGrant[]) {
    if (job.cpus !== undefined && job.cpus > maxJobCpus) throw bad(`cpus must be 1 to ${maxJobCpus}`);
    const memoryMiB = job.isolation === "guest" ? job.memoryMiB ?? Math.min(2048, config.maxMemoryMiB) : 0;
    const mustUseWasm = job.isolation === "guest" && !job.root && !job.architecture && (job.backend === "wasm" ||
      job.backend === undefined && (nativeVmUnsupported({ memoryMiB }) !== undefined ||
        job.network === "direct" && nativeDirectNetwork !== true ||
        !guestBackends?.some(backend => backend.kind === "native-vm")));
    const execute = scope === "workspace-commands" ? await prepareWorkspace() : prepareGuest();
    return { cpus: job.cpus, timeoutMs: job.timeoutMs, execute, memoryMiB,
      // A standing guest has its own disk.
      workDisk: job.isolation === "guest" && !mustUseWasm && !job.standing,
      cpuLimit: mustUseWasm ? Math.min(maxJobCpus, wasmCpuStateLimit(memoryMiB)) : maxJobCpus };

    async function prepareWorkspace(): Promise<ExecuteJob> {
      if (!workspaceStream || job.isolation !== "process") throw bad("A workspace submission carries a process job");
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
      if (!startGuest || !guestBackends || !guestBackend || job.isolation !== "guest") throw bad("A guest submission carries a guest job");
      if (job.network === "direct" && allowGuestNetwork !== true) {
        throw failure(403, "DirectGuestNetworkDisabled", "Direct guest networking is disabled on this provider. Start it with --allow-guest-network to enable it");
      }
      if (job.network === "direct") {
        const conflict = directNetworkMountConflict(job.mounts ?? []);
        if (conflict !== undefined) throw bad(`Direct networking cannot mount ${conflict}: it would cover ${directNetworkResolverPath}`);
        const requiresNative = job.backend === "native-vm" || job.root !== undefined || job.architecture !== undefined;
        if (requiresNative && nativeDirectNetwork !== true) {
          throw bad(nativeDirectNetworkReason ?? "This provider's native launcher does not support direct networking");
        }
      }
      const executeGuest = startGuest;
      const backends = guestBackends;
      const defaultBackend = guestBackend;
      if (job.where.kind === "here" || (job.where.kind === "provider" && job.where.id !== self)) {
        throw bad("Guest placement does not match the receiving provider");
      }
      const backend = job.root || job.architecture ? "native-vm" : job.backend;
      if (backend && !backends.some(candidate => candidate.kind === backend)) {
        throw bad(`This provider has no ${backend} backend`);
      }
      if (job.architecture && job.architecture !== architecture) {
        throw bad(`This provider runs ${guestPlatform(architecture)} guests and the job needs ${guestPlatform(job.architecture)}`);
      }
      const nativeLimit = backend === "native-vm" ? nativeVmUnsupported(job) : undefined;
      if (nativeLimit) throw bad(job.root ? nativeLimit : `${nativeLimit}. Use the wasm backend`);
      if (job.root && !roots?.has(job.root.sha256, isImageRoot(job.root))) throw failure(409, "RootMissing", "The requested root is not prepared on this provider");
      // The same rule that sets the reservation's CPU limit and native work disk decides the launch backend.
      const wasmLimit = mustUseWasm ? wasmUnsupported({ cpus: job.cpus, memoryMiB }) : undefined;
      if (wasmLimit) {
        if (job.backend === "wasm") throw bad(`${wasmLimit}. Use the native-vm backend`);
        if (!backends.some(backend => backend.kind === "native-vm")) throw bad(`${wasmLimit}. This provider has no native-vm backend`);
        throw bad(`${wasmLimit}. ${nativeVmUnsupported({ memoryMiB }) ??
          nativeDirectNetworkReason ?? "This provider's native launcher does not support direct networking"}`);
      }
      if (memoryMiB < 64 || memoryMiB > config.maxMemoryMiB) throw bad(`memoryMiB must be 64 to ${config.maxMemoryMiB}`);
      const requestJob = { command: job.command, args: job.args ?? [], memoryMiB,
        env: executionEnvironment(job.env), input: job.input, cwd: job.cwd, user: job.user,
        ...(job.network !== undefined && { network: job.network }) };
      const mounts = job.mounts?.length ? grantedMounts(grants, job.mounts, id) : undefined;
      return async (cpus, context, send, root, workDisk, span) => {
        send({ type: "accepted", job: id, provider: self });
        span?.admitted();
        let launchFailed = false;
        const result = await executeGuest({ ...requestJob, cpus, ...(job.workspaceEdits && { workspaceEdits: job.workspaceEdits }), ...(job.workspaceChanges && { workspaceChanges: job.workspaceChanges }),
          ...(job.workspaceOverlay && { workspaceOverlay: job.workspaceOverlay }), ...(job.machineStore && { machineStore: job.machineStore }), ...(backend && { backend }), ...(mounts && { mounts }),
          ...(root && { root: { image: root.image, sha256: root.receipt.sha256 } }), ...(job.standing && { standing: { project: job.standing, submitter } }), ...(workDisk && { workDisk }) },
          { ...context, ...(span && { span: true as const }),
            onResidentMemory: read => {
              const slot = active.get(id);
              if (slot) slot.memory = read;
            },
            onEvent: event => {
              if (event.type === "output" && (event.stream === "stdout" || event.stream === "stderr") && event.data instanceof Uint8Array) {
                const data = Buffer.from(event.data.buffer, event.data.byteOffset, event.data.byteLength);
                if (span && event.stream === "stdout") return span.output(data);
                return send({ type: "output", stream: event.stream, data });
              }
              // The host holds the guest for want of disk space, which is not the job's time.
              if (event.type === "paused") active.get(id)?.clock.pause();
              if (event.type === "resumed") active.get(id)?.clock.resume();
              if (event.type === "started") launchFailed = event.pid === undefined;
              if (event.type !== "booted") return;
              send({ type: "booted", backend: backends.find(backend => backend.kind === event.backend) ?? defaultBackend });
            } });
        const observed = result.placement?.guest;
        if (span?.failure) throw span.failure;
        const direct = await span?.finish();
        const receipt = parseReceipt({ kind: "guest", job: id, provider: { id: self, name: hostName },
          ...(job.network !== undefined && { network: job.network }),
          ...(launchFailed && result.backend?.kind === "native-vm" && result.exitCode === 127 ? { commandNotFound: true } : {}),
          backend: result.backend ?? defaultBackend, ...(result.fallback && { fallback: result.fallback }), placement: { onlineCpus: observed?.onlineCpus, cpuList: observed?.online,
            memoryMiB: observed?.linuxMemTotalMiB }, timings: { queuedMs: 0, bootMs: result.timing?.bootMs,
            execMs: result.timing?.execMs, stopMs: result.timing?.stopMs },
          ...(root && { root: root.receipt }),
          ...(mounts && { mounts: job.mounts }),
          ...(mounts && result.filesystem && { filesystem: result.filesystem }),
          transfers: [transfer, ...(root?.transfer ? [root.transfer] : []), ...(result.transfers ?? []), ...(direct ?? [])],
          decided: { provider: job.where.kind === "provider" ? "pinned" : "first-fit", backend: backend ? "pinned" : "provider-rule" } });
        if (!receipt.ok) throw Error(`Invalid guest receipt at ${receipt.error.path}. ${receipt.error.message}`);
        const output = captureOutput();
        if (!span) output.append("stdout", result.stdout ?? "");
        output.append("stderr", result.stderr ?? "");
        const capped = output.finish();
        const captured = { ...capped, truncated: {
          stdout: !span && (capped.truncated.stdout || result.truncated?.stdout === true),
          stderr: capped.truncated.stderr || result.truncated?.stderr === true,
        } };
        send({ type: "stopped" });
        if (context.signal.aborted || result.signal != null) {
          return { status: "killed", signal: String(result.signal ?? context.signal.reason.name), receipt: receipt.value, ...captured };
        }
        if (result.exitCode === null) throw Error("The guest did not report an exit status");
        return { status: "done", exitCode: result.exitCode, receipt: receipt.value, ...captured };
      };
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const { pathname } = new URL(String(request.url), "http://provider");
    if (files && await files.route(request, response, pathname)) return;
    if (roots && request.method === "GET" && pathname.startsWith(imageFilePath)) {
      // The same grant that lets a member send this provider a job, from the member it was issued to.
      const peer = requestPeer(request), member = await membership.authorize(peer, bearer(request), "guest-jobs");
      if (member !== peer) throw failure(403, "Forbidden", "The grant belongs to another member");
      return roots.serveLayer(request, response, pathname, member);
    }
    if (await membership.route(request, response, pathname)) return;
    const upload = /^\/v1\/guest-roots\/([^/]+)\/([\da-f-]{36})$/.exec(pathname);
    const uploadId = upload && upload[1] === self ? parseJobId(upload[2]) : undefined;
    if ((request.method === "PUT" || request.method === "POST") && uploadId?.ok) return stageRoot(request, response, uploadId.value);
    throw failure(404, "NotFound", `${request.method} ${pathname} is not an endpoint`);
  }

  async function streamPeerJob(session: PeerSession, id: JobId,
    run: Awaited<ReturnType<typeof prepareRun>>, admitted: ReturnType<typeof admit>,
    input: ReturnType<typeof jobStdin> | undefined, root: GuestRootImage | undefined, workDisk: WorkDisk | undefined,
    span: SpanStreams | undefined, sender: ReturnType<typeof jobRecordSender>) {
    await using pinnedRoot = root;
    await using _workDisk = workDisk && { [Symbol.asyncDispose]: () => releaseWorkDisk(workDisk) };
    const { cpus, controller, release } = admitted;
    const stop = () => {
      input?.close();
      span?.dispose();
      release();
    };
    // The submitter left before the job started.
    if (session.frames.signal.aborted) return stop();
    const { signal } = controller;
    using _disconnect = addAbortListener(session.frames.signal,
      () => controller.abort(new DOMException("The client disconnected", "AbortError")));
    using _held = { [Symbol.dispose]: session.frames.retain() };
    const started = Date.now();
    let outcome: ContractOutcome;
    try {
      signal.throwIfAborted();
      outcome = await run.execute(cpus, { id, signal, ...(input && { onStdin: span ? writer => span.attach(writer) : input.attach }) },
        event => sender.send(event), pinnedRoot, workDisk, span);
    } catch (error) {
      outcome = { status: "lost", provider: self, reason: span?.failure?.message ?? (serialize(error).message || "The job failed") };
      log(`job ${id} failed after ${Date.now() - started} ms: ${field(error, "name")}: ${field(error, "message")}`);
    } finally {
      stop();
    }
    await sender.finish(outcome);
  }

  /** Serves job calls on a peer session. The session's TLS identity must hold the submitted grant. */
  async function handlePeer(session: PeerSession, frame: PeerCommandHeader, body: Buffer, signal: AbortSignal): Promise<PeerReply> {
    // The frame layer aborts a call's signal when the submitter resets its stream.
    if (frame.operation === peerOperation.reset) return {};
    if (frame.operation === peerOperation.spanLink) return spans?.handle(session, frame, body, signal) ?? { error: 22 };
    if (frame.operation !== peerOperation.job) throw new Error("Not a peer job call");
    let jobs = peerJobs.get(session);
    if (!jobs) peerJobs.set(session, jobs = new Map());
    if (frame.handle === peerJobControl.cancel) {
      if (body.length) throw new Error("A peer job cancellation carries no body");
      const running = jobs.get(frame.stream);
      running?.controller.abort(new DOMException("The client cancelled the job", "AbortError"));
      await running?.settled;
      return {};
    }
    if (frame.handle === peerJobControl.input || frame.handle === peerJobControl.endInput) {
      const running = jobs.get(frame.stream);
      if (signal.aborted || !running || running.controller.signal.aborted) return { body: encodePeerJobInputReply("JobStdinClosed") };
      if (!running.input) return { body: encodePeerJobInputReply("JobStdinUnavailable") };
      return running.input.accept(parsePeerJobInput(frame.handle, frame.offset, body));
    }
    if (frame.handle !== peerJobControl.start || jobs.has(frame.stream)) throw new Error("Invalid peer job call");
    // Claim the stream before any await, so a second start on it fails above.
    const claim = new AbortController();
    const settlement = Promise.withResolvers<void>();
    jobs.set(frame.stream, { controller: claim });
    try {
      const start = parsePeerJobStart(body);
      if (!start.ok) throw bad(`${start.error.path}: ${start.error.message}`);
      const { kind, id, grant, job, mountGrants, stdin, span: roster } = start.value;
      if (roster) jobs.set(frame.stream, { controller: claim, settled: settlement.promise });
      if (roster && (!spans || !roster.jobs.some(entry => entry.job === id && entry.provider === self))) {
        throw bad("The Span member job does not match this provider");
      }
      if (roster && job.isolation === "guest" && job.workspaceOverlay) throw bad("A Span member cannot use a workspace overlay");
      if (roster && job.isolation === "guest" && job.standing) throw bad("A Span member cannot run in a standing guest");
      const scope: JobScope = kind === "workspace" ? "workspace-commands" : "guest-jobs";
      if (scope === "workspace-commands" ? !workspaceStream : !(startGuest && guestBackends && guestBackend)) {
        throw failure(404, "NotFound", `This provider does not run ${kind} jobs`);
      }
      const owner = async () => {
        const member = await membership.authorize(session.peer, grant, scope);
        if (member !== session.peer) throw failure(403, "Forbidden", "The grant belongs to another member");
        return member;
      };
      const submitter = await owner();
      const transfer: JobTransfer = { kind: "job", protocol: "tls", links: [{ sender: session.link.receiver, receiver: session.link.sender }] };
      const run = await prepareRun(job, id, submitter, scope, transfer, mountGrants);
      const member = await owner();
      // A submitter that abandoned this call before admission sends a cancel nobody would receive.
      signal.throwIfAborted();
      claim.signal.throwIfAborted();
      const admitted = admit(id, scope, member, run.cpus, run.memoryMiB, run.timeoutMs, undefined, run.cpuLimit, !!roster);
      const wanted = job.isolation === "guest" ? job.root : undefined;
      let root: GuestRootImage | undefined;
      let workDisk: WorkDisk | undefined;
      let sender: ReturnType<typeof jobRecordSender>;
      let span: SpanStreams | undefined;
      try {
        root = wanted && roots?.acquire(wanted.sha256, id, member, isImageRoot(wanted));
        if (wanted && !root) throw failure(409, "RootMissing", "The requested root is no longer prepared on this provider");
        const preparing = AbortSignal.any([signal, claim.signal, admitted.controller.signal, session.frames.signal]);
        if (run.workDisk && workDisks) workDisk = await workDisks.allocate(preparing);
        preparing.throwIfAborted();
        sender = jobRecordSender(session, frame.stream, admitted.controller.signal, cause => admitted.controller.abort(cause));
        span = roster && spans?.add(roster, id, member, admitted.controller, data => sender.send({ type: "output", stream: "stdout", data }));
      } catch (error) {
        admitted.release();
        try { if (workDisk) await releaseWorkDisk(workDisk); }
        finally { await root?.[Symbol.asyncDispose](); }
        if (admitted.deadlinePassed()) {
          throw failure(503, "WorkDiskTimeout", `The job's ${admitted.timeoutMs / 1000} s deadline passed while this provider prepared its work disk`);
        }
        if (error instanceof WorkDiskRefused) throw failure(429, "Busy", error.message);
        if (error instanceof WorkDiskUnsupported) throw failure(503, "WorkDiskUnavailable", error.message);
        throw error;
      }
      const input = stdin ? jobStdin(AbortSignal.any([admitted.controller.signal, session.frames.signal])) : undefined;
      if (span && input) input.attach(span);
      jobs.set(frame.stream, { controller: admitted.controller, ...(input && { input }), ...(roster && { settled: settlement.promise }) });
      // The frame layer writes this reply once the handler returns. Records start after it, so the submitter
      // learns of admission before any event.
      setImmediate(() => void streamPeerJob(session, id, run, admitted, input, root, workDisk, span, sender)
        // Reporting one job must never end the provider and every other job with it.
        .catch(error => log(`job ${id}: could not report its end: ${serialize(error).message}`))
        .finally(() => { jobs.delete(frame.stream); settlement.resolve(); }));
      return { body: encodePeerJobReply({ admitted: true }) };
    } catch (error) {
      jobs.delete(frame.stream);
      settlement.resolve();
      const { expected, status, error: { name, message } } = refusal(error);
      if (!expected) log(`peer job refused: ${field(error, "name")}: ${field(error, "message")}`);
      return { body: encodePeerJobReply({ refused: { status, name, message, host: hostName } }) };
    }
  }

  const listener = (request: IncomingMessage, response: ServerResponse) => handle(request, response).catch(error => {
    if (response.destroyed) return;
    if (response.headersSent) { response.end(); return; }
    const refused = refusal(error);
    if (refused.expected && request.url?.startsWith("/v1/guest-roots/")) {
      membershipResponse(response, refused.status, { status: "refused", reason: { kind: "no-fit", providers: [
        { name: hostName, state: "ready", why: refused.error.message },
      ] } });
    } else membershipResponse(response, refused.status, { error: refused.error });
  });
  // Node's default five-minute body timeout can cut a root upload short
  // while the admitted builder still has time left.
  const server = createHttpsServer(roots ? { ...tls, requestTimeout: Math.max(300_000, config.maxSeconds * 1000) } : tls, listener);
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
  return Object.assign(server, { active, cancelJobs, handlePeer, freeCores: () => freeCores(), memoryOffer, freeMemoryMiB, freeGuestBudgetMiB: remainingBudget, reservedMemoryMiB, watchMemory, held,
    /** Another build takes this provider's new work. */
    replaced: () => spans?.replaced(),
    freeSlots: () => closing ? 0 : Math.max(0, config.concurrency - usedSlots()) });
}
