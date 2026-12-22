import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { guestPlatform, guestRootBuilder, isImageRoot, parseJob, parseJobId } from "@fabric/contract";
import type { DataTransfer, ExportName, GuestImageFetch, GuestJob, GuestRoot, JobEvent, JobId, JobOutcome, Mount, MountGrant, Offer, ProviderId, ProviderView, ReadyProviderView } from "@fabric/contract";
import { membershipBodyLimit, membershipWire, nativeVmMinimumMiB, wasmCpuStateRefusal, wasmGuestMaximumMiB } from "@fabric/contract/membership";
import type { ProviderAddress } from "@fabric/contract/membership";
import { declaredLinks, transportCandidates } from "@fabric/contract/transports";
import { membershipReply, pinnedRequest, PinnedRequestDispatched } from "@fabric/contract/membership-tls";
import type { IdentityKey } from "@fabric/contract/membership-tls";
import type { membershipClient } from "./discovery-enrollment.ts";
import { providerIdentity, requestTimedOut } from "./discovery-registry.ts";
import type { ProviderRegistry } from "./discovery-registry.ts";
import { stageGuestImage, stageGuestRoot } from "./guest-root-upload.ts";
import type { RdmaRootSource } from "./guest-root-upload.ts";
import type { RootRdmaOffer } from "@fabric/contract";
import { spanWirePath } from "@fabric/contract/span";
import { PeerJobClient } from "./peer-jobs.ts";
import { encodePeerJobStart, peerBulkBytes } from "@fabric/contract/peer";
import type { PeerJobWriter } from "@fabric/contract/peer";
import { errorMessage, field } from "@fabric/contract/wire";
import { listFileExports, requestFileGrant } from "./file-grants.ts";

interface Reservation {
  provider: ProviderId;
  cpus: number;
  memoryMiB: number;
  accepted: boolean;
  preparingRoot?: boolean;
}

export interface FleetDiagnostic {
  readonly provider?: ProviderId;
  readonly name: string;
  readonly state: string;
  readonly why: string;
}

export interface ScheduledJob {
  readonly index: number;
  readonly provider?: { readonly id: ProviderId; readonly name: string };
  readonly outcome: JobOutcome | { readonly status: "queued"; readonly reason: readonly FleetDiagnostic[] };
  readonly refusals: readonly FleetDiagnostic[];
  readonly elapsedMs?: number;
}

/** Initial sizing waits for the roster. A resize samples just the member that was refused. */
export type MaxSpanResources = (resize?: "member") => Promise<{ cpus: number; memoryMiB: number }>;

interface ScheduleOptions {
  /** Queue budget in milliseconds. It bounds placement and pre-dispatch. Once the guest is submitted, the provider controls the run deadline. */
  deadlineMs?: number;
  signal?: AbortSignal;
  providers?: ReadonlySet<ProviderId>;
  span?: import("@fabric/contract/span").SpanJob;
  /** After every member finishes preparation, return this native member's live size. The job sets its ceiling. */
  maxSpanResources?: MaxSpanResources;
  rootArchive?: (root: GuestRoot) => Readable;
  rootRdma?: (offer: RootRdmaOffer, root: GuestRoot, target: ProviderAddress, signal: AbortSignal) => Promise<readonly RdmaRootSource[]>;
  rootBuilder?: RootRdmaOffer["builder"];
  onRootTransfer?: (transfer: DataTransfer & { provider: string; bytes: number; transferMs: number; buildMs: number; kind: "archive" | "image" }) => void;
  /** A provider fetched an image that a job names by digest, or found it on its machine. */
  onImageFetch?: (fetched: GuestImageFetch & { provider: string }) => void;
  /** A provider starts staging a job's root before it admits the job. */
  onRootStaging?: (provider: string) => void;
  onEvent?: (index: number, event: JobEvent) => unknown;
  onStdin?: (index: number, writer: PeerJobWriter) => void;
  admission?: FleetAdmission;
  /** The submitter holds these publications open and restricts placement to their audience. Grants still come from the exporter. */
  localExports?: ReadonlySet<ExportName>;
  /** Synchronously observes each terminal result, in completion order. Observer exceptions are ignored. */
  onSettled?: (job: ScheduledJob) => void;
}

interface Exporter {
  readonly target: ProviderAddress;
  readonly snapshot: Mount["snapshot"];
  /** Providers that may receive grants, or "enrolled" for every member. Undefined when the exporter does not say. */
  readonly allow: "enrolled" | readonly ProviderId[] | undefined;
}

/** Once every export has a publisher, how long after the question a second publisher can still answer. */
const secondPublisherMs = 1_000;

const connectionReset = (error: unknown) => [error, error instanceof Error ? error.cause : undefined]
  .some(cause => cause instanceof Error && "code" in cause && cause.code === "ECONNRESET");

const ready = (view: ProviderView): view is ReadyProviderView => view.state === "ready";

/** A membership or exporter request that failed, or a mount no exporter grants. A promise caller receives `cause`. */
class Unavailable extends Data.TaggedError("Unavailable")<{ readonly cause: unknown }> {}
const unavailable = (cause: unknown) => new Unavailable({ cause });

/** Interrupting the Effect aborts the request's signal. */
const request = <A>(send: (stop: AbortSignal) => Promise<A>) => Effect.tryPromise({ try: stop => send(stop), catch: unavailable });

/** Runs a pool Effect for a promise caller. An abort rejects with the signal's reason and interrupts every request in flight. */
async function settle<A>(effect: Effect.Effect<A, Unavailable>, signal: AbortSignal | undefined): Promise<A> {
  signal?.throwIfAborted();
  const exit = await Effect.runPromiseExit(effect, { signal });
  if (Exit.isSuccess(exit)) return exit.value;
  signal?.throwIfAborted();
  const failure = Cause.squash(exit.cause);
  throw failure instanceof Unavailable ? failure.cause : failure;
}

export type FleetFit = {
  [Key in "cpus" | "memoryMiB" | "architecture" | "backend" | "network" | "root"]?: GuestJob[Key] | undefined;
} & {
  /** The provider admits a Span member past its idle cores. Only its own answer tells whether the member fits. */
  spanMember?: boolean;
};

type Placement = NonNullable<ReturnType<typeof placeFleetJob>>;

/** Coordinates one submission with other submitters. A turn ends at admission or when the attempt gives up. */
export interface FleetAdmission {
  select(job: FleetFit, targets: readonly ProviderId[],
    fits: (target: ProviderId, job: FleetFit) => boolean,
    place: (blocked: ReadonlySet<ProviderId>) => Placement | undefined,
    remaining: () => number): { placement: Placement; release(admitted: boolean): Promise<void> } | undefined;
}

const defaultMemory = (maximum: number) => Math.min(2048, maximum);

function holdsRoot(job: FleetFit, offer: Offer) {
  return job.root !== undefined && offer.roots?.cached.includes(job.root.sha256) === true;
}

type GuestFit = FleetFit & { needsRoot?: boolean; timeoutMs?: number | undefined };

/**
 * The backend the provider will run this job on, as its admission decides before the job starts.
 * Root and architecture jobs need native-vm. An unpinned job runs on Wasm when native-vm is absent, too small
 * for it, or refuses its direct networking. Otherwise the provider picks native-vm, and a published native admission
 * refusal means it would refuse the job rather than fall back.
 */
function effectiveBackend(job: GuestFit, memoryMiB: number, native: boolean, nativeNetworkRefusal?: string) {
  const pinned = job.root || job.needsRoot || job.architecture ? "native-vm" : job.backend;
  if (pinned) return { backend: pinned, pinned: true };
  const networkRefused = job.network === "direct" && !!nativeNetworkRefusal;
  return { backend: !native || memoryMiB < nativeVmMinimumMiB || networkRefused ? "wasm" as const : "native-vm" as const, pinned: false };
}

function wasmRefusal(cpus: number, memoryMiB: number) {
  if (memoryMiB > wasmGuestMaximumMiB) return `Would run this job in a wasm guest, which takes at most ${wasmGuestMaximumMiB} MiB`;
  return wasmCpuStateRefusal(cpus, memoryMiB);
}

const incompatible = (why: string) => ({ verdict: "incompatible" as const, why });

function fit(job: GuestFit, view: ReadyProviderView, offer: Offer, imageOnly?: (offer: RootRdmaOffer, id: ProviderId) => boolean) {
  const { capabilities } = view;
  const rooted = !!(job.root || job.needsRoot);
  if (job.network === "direct" && capabilities.directNetworking !== true) {
    return incompatible("Direct guest networking is disabled on this provider. Start it with --allow-guest-network to enable it");
  }
  const cpus = job.cpus ?? 1;
  const memoryMiB = job.memoryMiB ?? defaultMemory(capabilities.limits.maxGuestMemoryMiB);
  if (job.architecture && job.architecture !== capabilities.architecture) {
    return incompatible(`Runs ${guestPlatform(capabilities.architecture)} guests and the job needs ${guestPlatform(job.architecture)}`);
  }
  if (memoryMiB > capabilities.limits.maxGuestMemoryMiB) return incompatible(`Admits up to ${capabilities.limits.maxGuestMemoryMiB} MiB per guest`);
  if (cpus > capabilities.limits.cores) return incompatible(`Admits up to ${capabilities.limits.cores} vCPUs per guest`);
  // Quiet providers append their active backends with one pause reason after any existing failures.
  const pause = !capabilities.backends.length && !offer.freeSlots && !offer.freeCores ? capabilities.unavailable.at(-1)?.why : undefined;
  const backends = pause === undefined ? capabilities.backends : capabilities.unavailable.filter(entry => entry.why === pause);
  if (!backends.some(candidate => candidate.kind !== "process")) return incompatible("No guest backend");
  const native = backends.some(candidate => candidate.kind === "native-vm");
  const { backend, pinned } = effectiveBackend(job, memoryMiB, native, capabilities.nativeNetworkRefusal);
  if (!backends.some(candidate => candidate.kind === backend)) return incompatible(`No ${backend} backend`);
  if (backend === "native-vm") {
    if (job.network === "direct" && capabilities.nativeNetworkRefusal) return incompatible(capabilities.nativeNetworkRefusal);
    if (memoryMiB < nativeVmMinimumMiB) {
      return incompatible(rooted ? `A root guest needs at least ${nativeVmMinimumMiB} MiB`
        : `A native-vm guest needs at least ${nativeVmMinimumMiB} MiB and this job asked for ${memoryMiB} MiB`);
    }
    const refusal = capabilities.nativeAdmissionRefusal;
    if (refusal) {
      const wasm = !pinned && backends.some(candidate => candidate.kind === "wasm") && !wasmRefusal(cpus, memoryMiB);
      return incompatible(`Native guests are blocked on this provider. ${refusal}${wasm ? " Request the wasm backend to run this job here." : ""}`);
    }
  }
  const roots = offer.roots;
  if (rooted && !roots) return incompatible("No enrolled root storage");
  if (backend === "wasm") {
    const refused = wasmRefusal(cpus, memoryMiB);
    if (refused) return incompatible(refused);
  }
  if (pause !== undefined) return { verdict: "waiting" as const, why: pause };
  const waiting = (why: string) => ({ verdict: "waiting" as const, backend, why });
  if (job.root && roots && !holdsRoot(job, offer)) {
    const reuseImage = roots.rdma && imageOnly?.(roots.rdma, capabilities.id);
    // Only the provider that fetches an image learns its size.
    const bytes = isImageRoot(job.root) ? 1 : job.root.imageBytes + (reuseImage ? 0 : job.root.archiveBytes);
    if (bytes > roots.stagingBytes) {
      return waiting(`Root staging needs ${bytes} bytes of disk space, with ${roots.stagingBytes} available for staging`);
    }
    if (offer.freeCores < guestRootBuilder.cpus || offer.freeGuestBudgetMiB < guestRootBuilder.memoryMiB ||
        offer.freeMemoryMiB < guestRootBuilder.memoryMiB) {
      return waiting("The root image builder needs two free vCPUs and 2048 MiB of guest RAM");
    }
  }
  if (memoryMiB > offer.freeGuestBudgetMiB) {
    return waiting(`${Math.max(0, offer.freeGuestBudgetMiB)} MiB unreserved in the declared guest RAM budget`);
  }
  const short = [
    offer.freeSlots < 1 && "0 free slots",
    !job.spanMember && cpus > offer.freeCores && `${Math.max(0, offer.freeCores)} free cores for ${cpus}`,
    memoryMiB > offer.freeMemoryMiB &&
      `${Math.max(0, offer.freeMemoryMiB)} MiB of live headroom above its memory floor for about ${memoryMiB} MiB`,
  ].filter(reason => typeof reason === "string");
  if (short.length) return waiting(short.join(", "));
  return { verdict: "available" as const, backend, cpus, memoryMiB, why: undefined };
}

export function evaluateGuest(job: GuestFit, view: ReadyProviderView, countJobs: boolean) {
  const { capabilities, offer } = view;
  const result = fit(job, view, offer);
  if (result.verdict === "incompatible") return result;
  if (!("backend" in result)) {
    return { ...result, ...(countJobs && !job.root && !job.needsRoot && { availableJobs: 0 }) };
  }
  const { backend, verdict, why } = result;
  const availableJobs = countJobs && !job.root && !job.needsRoot
    ? verdict === "waiting" ? 0 : Math.floor(Math.min(offer.freeSlots, offer.freeCores / result.cpus,
      offer.freeGuestBudgetMiB / result.memoryMiB, offer.freeMemoryMiB / result.memoryMiB))
    : undefined;
  return {
    verdict, ...(why !== undefined && { why }),
    backend, platform: backend === "wasm" ? "linux/arm64" as const : guestPlatform(capabilities.architecture),
    effectiveTimeoutMs: Math.min(job.timeoutMs ?? Infinity, capabilities.limits.maxSeconds * 1000),
    ...(availableJobs !== undefined && { availableJobs }),
    ...(job.needsRoot && !job.root && { rootSizePending: true as const }),
  };
}

/**
 * Providers that a larger one on the same machine stands in for. A small second enrollment holds a machine's room for
 * a special purpose. It looks idle beside the busy main one, but a job there takes that room and uses the same hardware.
 */
function smallerOnTheirMachine(job: FleetFit, providers: readonly ReadyProviderView[]) {
  const takes = providers.filter(view => fit(job, view, view.offer).verdict !== "incompatible");
  return new Set(takes.filter(({ capabilities: small }) => small.host !== undefined && takes.some(({ capabilities: large }) =>
    large.host === small.host && large.limits.maxGuestMemoryMiB > small.limits.maxGuestMemoryMiB)).map(view => view.capabilities.id));
}

/** Planning needs only the placement fields. Execution can pass the complete job. */
export function placeFleetJob(job: GuestJob | (FleetFit & Pick<GuestJob, "where">), providers: readonly ReadyProviderView[],
  reserved: readonly Pick<Reservation, "provider" | "cpus" | "memoryMiB" | "preparingRoot">[] = [], excluded: ReadonlySet<ProviderId> = new Set(),
  imageOnly?: (offer: RootRdmaOffer, id: ProviderId) => boolean) {
  const smaller = job.where.kind === "provider" ? undefined : smallerOnTheirMachine(job, providers);
  const ranked = providers.flatMap(view => {
    const { id } = view.capabilities;
    if (excluded.has(id) || smaller?.has(id) || (job.where.kind === "provider" && job.where.id !== id) || job.where.kind === "here") return [];
    const reservations = reserved.filter(reservation => reservation.provider === id);
    if (job.root && !holdsRoot(job, view.offer) && reservations.some(reservation => reservation.preparingRoot)) return [];
    const offer = reservations.reduce((offer, job) => {
      const freeGuestBudgetMiB = offer.freeGuestBudgetMiB - job.memoryMiB;
      return { ...offer, freeSlots: offer.freeSlots - 1, freeCores: offer.freeCores - job.cpus,
        freeMemoryMiB: Math.min(freeGuestBudgetMiB, offer.freeMemoryMiB - job.memoryMiB),
        freeGuestBudgetMiB,
      };
    }, view.offer);
    const resources = fit(job, view, offer, imageOnly);
    if (resources.verdict !== "available") return [];
    const { cpus, memoryMiB } = resources;
    return [{ view, offer, cpus, memoryMiB }];
  }).sort((a, b) => Number(holdsRoot(job, b.offer)) - Number(holdsRoot(job, a.offer)) ||
    b.offer.freeSlots - a.offer.freeSlots || b.offer.freeCores - a.offer.freeCores ||
    b.offer.freeMemoryMiB - a.offer.freeMemoryMiB || a.view.capabilities.id.localeCompare(b.view.capabilities.id));
  const first = ranked[0];
  if (first?.offer.hostCpuPercent === undefined) return first;
  const sampled = ranked.filter(({ offer }) => offer.hostCpuPercent !== undefined);
  const spare = sampled.filter(hasCpuRoom);
  const candidates = spare.length ? spare : sampled;
  const cached = holdsRoot(job, candidates[0]!.offer);
  return candidates.reduce((best, candidate) => holdsRoot(job, candidate.offer) === cached &&
    candidate.offer.hostCpuPercent! < best.offer.hostCpuPercent! ? candidate : best);
}

// Host CPU includes non-Fabric work. Free cores give a conservative estimate after reservations.
function hasCpuRoom({ offer, cpus }: { offer: Offer; cpus: number }) {
  return offer.hostCpuPercent !== undefined && offer.freeCores * (100 - offer.hostCpuPercent) >= cpus * 100;
}

const placeholder = parseJobId("00000000-0000-4000-8000-000000000000");
if (!placeholder.ok) throw new Error(placeholder.error.message);
const placeholderJob = placeholder.value;
/** Room left in a submission for each mount's grant. A grant's URL and token are far shorter. */
const mountGrantAllowance = 4096;

export class EnrolledProviderPool {
  readonly registry: ProviderRegistry;
  readonly self: ProviderAddress | undefined;
  readonly #client: ReturnType<typeof membershipClient>;
  readonly #key: IdentityKey;
  readonly #jobs: PeerJobClient;

  constructor(registry: ProviderRegistry, client: ReturnType<typeof membershipClient>, key: IdentityKey, self?: ProviderAddress,
    localLinks: readonly import("@fabric/contract/transports").LinkInterface[] = declaredLinks(self)) {
    this.registry = registry;
    this.#client = client;
    this.#key = key;
    this.#jobs = new PeerJobClient({ key, localLinks });
    this.self = self;
  }

  async sampleHost(id: ProviderId) {
    const target = this.registry.target(id);
    if (!target) throw new Error(`Provider ${id} is no longer ready`);
    const grant = await this.#client.grant(id, "discovery");
    const response = await pinnedRequest(target, "/v1/membership/host", { headers: { authorization: `Bearer ${grant}` } });
    return membershipReply(response, membershipWire.hostSample, membershipBodyLimit);
  }

  /**
   * Asks every ready provider at once which exports it publishes, and who may receive their grants. An error says why
   * an export has no single publisher. A provider that does not answer holds up nothing that another one publishes. It
   * could be a second publisher, and counts as one only if it answers within `secondPublisherMs`, as an unreachable
   * provider never does.
   */
  async #findExports(names: readonly ExportName[], stop: AbortSignal) {
    const found = new Map(names.map((name): [ExportName, Exporter[]] => [name, []]));
    const silent: { name: string; error: unknown }[] = [];
    const answered = Promise.withResolvers<void>();
    const done = new AbortController();
    const signal = AbortSignal.any([stop, done.signal]);
    const asked = !names.length ? [] : this.registry.list().filter(ready).map(async ({ capabilities: { id, name } }) => {
      const target = this.registry.target(id);
      if (!target) return;
      try {
        for (const item of await listFileExports(target, this.#key, signal)) {
          found.get(item.name)?.push({ target, allow: item.allow, snapshot: item.snapshot });
        }
        if ([...found.values()].every(exporters => exporters.length)) answered.resolve();
      } catch (error) {
        if (!errorMessage(error).includes("HTTP 404")) silent.push({ name: `${name} at ${target.url}`, error });
      }
    });
    await Promise.race([Promise.all(asked), Promise.all([answered.promise, delay(secondPublisherMs, undefined, { signal }).catch(() => {})])]);
    const cause = (silent.find(({ error }) => requestTimedOut(error) || connectionReset(error)) ?? silent[0])?.error;
    const unanswered = silent.map(({ name, error }) => `${name} (${errorMessage(error)})`).join(", ");
    done.abort();
    stop.throwIfAborted();
    return new Map([...found].map(([name, exporters]): [ExportName, Exporter | Error] => {
      const [first, second] = exporters;
      if (second) return [name, new Error(`Export ${name} is published by more than one provider`)];
      return [name, first ?? (unanswered
        ? new Error(`unknown export ${name}. These providers did not say what they publish: ${unanswered}`, { cause: cause instanceof PinnedRequestDispatched ? cause.cause : cause })
        : new Error(`unknown export ${name}`))];
    }));
  }

  #exports(names: readonly ExportName[]) {
    return request(stop => this.#findExports(names, stop));
  }

  #mountGrants(mounts: readonly Mount[], audience: ProviderId, job: JobId, local?: ReadonlySet<ExportName>) {
    const names = mounts.map(mount => mount.export).filter(name => !local?.has(name));
    return Effect.flatMap(this.#exports(names), exports => Effect.forEach(mounts, mount => {
      const exporter = exports.get(mount.export);
      if (exporter instanceof Error) return Effect.fail(unavailable(exporter));
      const target = local?.has(mount.export) ? this.self : exporter?.target;
      if (!target) return Effect.fail(unavailable(new Error(`unknown export ${mount.export}`)));
      return request(stop => requestFileGrant(target, this.#key, { export: mount.export, audience, job, mode: mount.mode,
        ...(mount.snapshot && { snapshot: mount.snapshot }) }, stop).catch((error: Error) => {
        throw Object.assign(error, { exporter: target.url });
      }));
    }));
  }

  mountGrants(mounts: readonly Mount[], audience: ProviderId, job: JobId, signal?: AbortSignal) {
    return settle(this.#mountGrants(mounts, audience, job), signal);
  }

  /**
   * Restricts each mount job to providers that can receive a grant for every export it mounts.
   * Returns a refusal for a job that no ready provider, or not its pinned provider, may run.
   */
  #mountPlacement(jobs: readonly GuestJob[], candidates: () => readonly ReadyProviderView[]) {
    const names = [...new Set(jobs.flatMap(job => job.mounts?.map(mount => mount.export) ?? []))];
    const published = request(() => this.registry.refresh({ waitForUnreachable: false })).pipe(
      Effect.andThen(this.#exports(names)),
      Effect.match({ onSuccess: found => found, onFailure: error => errorMessage(error.cause) }),
    );
    return Effect.map(published, exports => {
      const known = new Map(this.registry.list().map(view => {
        const { id, name } = providerIdentity(view);
        return [id, name];
      }));
      const named = (ids: readonly ProviderId[]) => ids.map(id => known.get(id) ?? id).join(", ");
      return jobs.map(job => {
        const limits: { export: ExportName; ids: readonly ProviderId[] }[] = [];
        for (const mount of job.mounts ?? []) {
          const exporter = typeof exports === "string" ? new Error(exports) : exports.get(mount.export) ?? new Error(`unknown export ${mount.export}`);
          if (exporter instanceof Error) return { refusal: { export: mount.export, why: exporter.message } };
          if (exporter.snapshot !== mount.snapshot) return { refusal: { export: mount.export, why: `Snapshot ID does not match export ${mount.export}` } };
          if (Array.isArray(exporter.allow)) limits.push({ export: mount.export, ids: exporter.allow });
        }
        const [first] = limits;
        if (!first) return {};
        const audience = limits.map(limit => `${limit.export} may be mounted by ${named(limit.ids)}.`).join(" ");
        if (job.where.kind === "provider") {
          const { id } = job.where;
          const denied = limits.find(limit => !limit.ids.includes(id));
          return denied ? { refusal: { export: denied.export, why: `${named([id])} may not mount ${denied.export}. ${audience}` } } : {};
        }
        const mountable = new Set(candidates().map(view => view.capabilities.id).filter(id => limits.every(limit => limit.ids.includes(id))));
        if (!mountable.size) {
          return { refusal: { export: first.export, why: `No ready provider may mount ${limits.map(limit => limit.export).join(" and ")}. ${audience}` } };
        }
        return { mountable };
      });
    });
  }

  async schedule(jobs: readonly GuestJob[], { deadlineMs = 60_000, signal, providers, span, maxSpanResources, onEvent, onStdin, onSettled, rootArchive, rootRdma, rootBuilder, onRootTransfer, onImageFetch, onRootStaging, admission, localExports }: ScheduleOptions = {}): Promise<ScheduledJob[]> {
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 2_147_483_647) throw new RangeError("Invalid fleet queue deadline");
    if (admission && (jobs.length !== 1 || span)) throw new TypeError("A fleet admission turn needs one non-Span guest");
    const local = this.self && localExports && new Set(localExports);
    const localLinks = this.self && declaredLinks(this.self);
    const imageOnly = rootRdma && rootBuilder && localLinks ? (offer: RootRdmaOffer, id: ProviderId) => {
      const target = this.registry.target(id);
      return offer.builder === rootBuilder && !!target &&
        transportCandidates(localLinks, target).some(candidate => candidate.kind === "rocev2");
    } : undefined;
    const pending = new Map(jobs.map((job, index) => {
      const parsed = parseJob(job);
      if (!parsed.ok) throw new TypeError(`Job ${index + 1} ${parsed.error.path}: ${parsed.error.message}`);
      const value = parsed.value;
      if (value.isolation !== "guest" || value.where.kind === "here" || (value.memoryMiB ?? 64) < 64) {
        throw new TypeError(`Job ${index + 1} needs fleet guest placement and at least 64 MiB of RAM`);
      }
      if (value.root && !isImageRoot(value.root) && !rootArchive) throw new TypeError(`Job ${index + 1} needs an archive source for its fleet root`);
      if (onStdin && value.input !== undefined) throw new TypeError(`Job ${index + 1} has one-shot and streaming stdin`);
      const pinned = value.where.kind === "provider" ? value.where.id : undefined;
      const spanJob = span?.jobs.find(member => member.provider === pinned)?.job;
      if (span && (!spanJob || !onStdin)) throw new TypeError("A Span member needs pinned placement and streaming stdin");
      if (maxSpanResources && (!span || jobs.length !== 1 || value.backend !== "native-vm" || !value.cpus || !value.memoryMiB)) {
        throw new TypeError("Maximum resources need one sized native Span member");
      }
      // A submission larger than one peer frame is refused by every provider, so it is refused here. Placement
      // sets cpus and memoryMiB and adds one grant per mount, so the check counts their largest size.
      const sized = { ...value, cpus: 9999, memoryMiB: 99_999_999 };
      let bytes;
      try { bytes = encodePeerJobStart({ kind: "guest", id: spanJob ?? placeholderJob, grant: "x".repeat(43), job: sized, mountGrants: [],
        ...(onStdin && { stdin: true }), ...(span && { span }) }).byteLength; }
      catch (error) { throw new TypeError(`Job ${index + 1}: ${errorMessage(error)}`); }
      if (bytes + (value.mounts?.length ?? 0) * mountGrantAllowance > peerBulkBytes) {
        throw new TypeError(`Job ${index + 1}: A peer job submission takes at most 1 MiB with its mount grants`);
      }
      // Only the native minimum must fit before staging. Root builder requirements still apply.
      const ceiling = maxSpanResources && { cpus: value.cpus!, memoryMiB: value.memoryMiB! };
      const jobToPlace = ceiling ? { ...value, cpus: 1, memoryMiB: nativeVmMinimumMiB } : value;
      return [index, { index, job: jobToPlace, ceiling, spanJob, refusals: new Map<string, FleetDiagnostic>(), retryAt: new Map<ProviderId, number>(),
        mountable: undefined as ReadonlySet<ProviderId> | undefined }];
    }));
    type Queued = NonNullable<ReturnType<typeof pending.get>>;
    const results: ScheduledJob[] = [];
    const allowed = (id: ProviderId) => !providers || providers.has(id);
    const self = this;
    const views = () => self.registry.list().filter(view => allowed(providerIdentity(view).id));
    const queuedAt = performance.now();
    const deadlineAt = queuedAt + deadlineMs;
    const remaining = () => deadlineAt - performance.now();
    /** None once the queue deadline passes. A request still in flight is aborted then, and none starts after it. */
    const beforeDeadline = <A, E>(work: Effect.Effect<A, E>) => Effect.suspend(() => {
      const left = remaining();
      return left > 0 ? Effect.timeoutOption(work, left) : Effect.succeedNone;
    });
    const reserved = new Set<Reservation>();
    const rootJobIds = new Map<number, JobId>();
    let probeFailure: string | undefined;
    let queueExpired = false;

    const complete = (job: ScheduledJob) => {
      results[job.index] = job;
      if (signal?.aborted) return;
      try { onSettled?.(job); }
      catch { /* Observers do not control the schedule. */ }
    };
    const expire = (work: Queued) => {
      const reason = views().map(view => {
        const { id, name } = providerIdentity(view);
        return { provider: id, name, state: view.state, why: view.state !== "ready" ? view.why
          : work.job.where.kind === "provider" && work.job.where.id !== id ? "Job is pinned to another provider"
            : work.mountable && !work.mountable.has(id) ? "May not mount the job's exports"
              : fit({ ...work.job, spanMember: !!span }, view, view.offer, imageOnly).why ?? "Queue deadline elapsed before admission" };
      });
      const diagnostics: FleetDiagnostic[] = [...reason];
      if (probeFailure || !reason.length) diagnostics.push({ name: "fabric", state: "unreachable", why: probeFailure ?? "No eligible providers discovered" });
      complete({ index: work.index, outcome: { status: "queued", reason: diagnostics }, refusals: [...work.refusals.values()] });
    };

    /** One admission attempt. Its reservation lasts until pre-dispatch is abandoned or the guest settles. */
    const attempt = (work: Queued, view: ReadyProviderView, reservation: Reservation,
      turn?: NonNullable<ReturnType<FleetAdmission["select"]>>) => Effect.gen(function*() {
      const provider = providerIdentity(view);
      const started = performance.now();
      const finish = (outcome: ScheduledJob["outcome"]) => complete({ index: work.index, provider, outcome,
        refusals: [...work.refusals.values()], elapsedMs: performance.now() - started });
      const park = () => {
        // An in-flight attempt can give up after the placement loop has stopped.
        if (queueExpired) expire(work);
        else pending.set(work.index, work);
      };
      const retry = (state: string, why: string) => {
        work.refusals.set(JSON.stringify([provider.id, state]), { provider: provider.id, name: provider.name, state, why });
        work.retryAt.set(provider.id, performance.now() + 500);
        park();
      };
      const target = self.registry.target(provider.id);
      if (!target) return retry("pre-dispatch", "Provider is no longer ready");
      const grant = yield* Effect.result(beforeDeadline(request(stop => self.#client.grant(provider.id, "guest-jobs", stop))));
      if (Result.isFailure(grant)) return retry("pre-dispatch", errorMessage(grant.failure.cause));
      if (Option.isNone(grant.success) || remaining() <= 0) return park();
      const token = grant.success.value;
      if (self.registry.target(provider.id)?.url !== target.url) return retry("pre-dispatch", "Provider address changed before dispatch");
      const id = parseJobId(work.spanJob ?? rootJobIds.get(work.index) ?? randomUUID());
      if (!id.ok) return yield* Effect.die(new Error(id.error.message));
      // A confirmed guest refusal can be retried. Keep the build associated with this run.
      if (work.job.root) rootJobIds.set(work.index, id.value);
      let grants: readonly MountGrant[] = [];
      const requested = work.job.mounts;
      if (requested?.length) {
        const named = requested[0];
        if (!named) return yield* Effect.die(new Error("A mount is missing its export"));
        const granted = yield* Effect.result(beforeDeadline(self.#mountGrants(requested, provider.id, id.value, local)));
        if (remaining() <= 0) return park();
        if (Result.isFailure(granted)) {
          const error = granted.failure.cause;
          // The request goes to the export's publisher, not to the provider this attempt is for. Without one, the
          // error names the providers that did not say what they publish.
          const exporter = field(error, "exporter");
          const description = (requested.length === 1 ? `a grant for ${named.export}` : "mount grants") + (exporter ? ` from ${exporter}` : "");
          const unlisted = exporter ? "" : `: ${errorMessage(error)}`;
          if (requestTimedOut(error)) {
            return retry("pre-dispatch", `Timed out requesting ${description}${unlisted}`);
          }
          // The exporter may have received the grant request. No guest has been submitted yet.
          if (connectionReset(error)) {
            return retry("pre-dispatch", `Connection reset while requesting ${description} (ECONNRESET)${unlisted}`);
          }
          return finish({ status: "refused", reason: { kind: "mount-denied", export: named.export, why: errorMessage(error) } });
        }
        if (Option.isNone(granted.success)) return park();
        grants = granted.success.value;
      }
      const root = work.job.root;
      if (root) {
        const offer = view.offer.roots?.rdma;
        try { onRootStaging?.(provider.name); }
        catch { /* Observers do not control admission. */ }
        const staged = yield* Effect.result(beforeDeadline(request(async stop => {
          if (isImageRoot(root)) return stageGuestImage(target, token, id.value, root, stop, localLinks);
          const rdma = offer && await rootRdma?.(offer, root, target, stop);
          return stageGuestRoot(target, token, id.value, root, () => rootArchive!(root), stop, rdma, localLinks);
        })));
        const refuseRoot = (why: string) => finish({ status: "refused",
          reason: { kind: "no-fit", providers: [{ name: provider.name, state: "ready", why }] } });
        if (Result.isFailure(staged)) return refuseRoot(errorMessage(staged.failure.cause));
        if (Option.isNone(staged.success)) {
          return finish({ status: "queued", reason: [{ provider: provider.id, name: provider.name, state: "root staging",
            why: "Queue deadline elapsed during root preparation" }] });
        }
        const prepared = staged.success.value;
        if (prepared.status === "busy") return retry("root staging", prepared.reason);
        if (prepared.status !== "ready") return refuseRoot(prepared.reason);
        reservation.preparingRoot = false;
        if ("fetched" in prepared && prepared.fetched) {
          try { onImageFetch?.({ provider: provider.name, ...prepared.fetched }); }
          catch { /* Observers do not control admission. */ }
        }
        if ("transfer" in prepared && prepared.transfer) {
          try { onRootTransfer?.({ provider: provider.name, ...prepared.transfer }); }
          catch { /* Observers do not control admission. */ }
        }
      }
      if (remaining() <= 0) return park();
      let submission = { ...work.job, cpus: reservation.cpus, ...(!root && { memoryMiB: reservation.memoryMiB }) };
      if (maxSpanResources && work.ceiling) {
        const size = yield* Effect.result(beforeDeadline(request(() => maxSpanResources())));
        if (Result.isFailure(size) || self.registry.target(provider.id)?.url !== target.url) {
          const why = Result.isFailure(size) ? errorMessage(size.failure.cause) : "Provider address changed before dispatch";
          return finish({ status: "refused", reason: { kind: "no-fit", providers: [{ name: provider.name, state: "ready", why }] } });
        }
        if (Option.isNone(size.success) || remaining() <= 0) return park();
        const { cpus, memoryMiB } = size.success.value;
        submission = { ...work.job, cpus: Math.min(work.ceiling.cpus, cpus), memoryMiB: Math.min(work.ceiling.memoryMiB, memoryMiB) };
      }
      // The queue deadline ends here. Only the caller's abort, which interrupts this fiber, stops a submitted guest.
      // Measure through the admission reply, before input and event observers can delay delivery.
      let queuedMs = 0, busy = false;
      const runGuest = (stop: AbortSignal) => self.#jobs.runGuest(target, token, submission, stop, event => {
        if (stop.aborted) return;
        if (event.type === "accepted") {
          reservation.accepted = true;
          if (turn) return turn.release(true).then(() => onEvent?.(work.index, event));
        }
        return onEvent?.(work.index, event);
      }, { id: id.value, grants, onAdmitted: () => { queuedMs = performance.now() - queuedAt; },
        onRefused: refusal => { busy = refusal.status === 429 && refusal.name === "Busy"; },
        ...(span && { span }), ...(onStdin && { onStdin: (writer: PeerJobWriter) => onStdin(work.index, writer) }) });
      const submit = () => {
        busy = false;
        return span
          ? Effect.uninterruptible(Effect.promise(() => runGuest(signal ?? new AbortController().signal)))
          : Effect.promise(runGuest);
      };
      let outcome = yield* submit();
      let resizes = 0;
      while (resizes < 3 && maxSpanResources && span && span.jobs.length > 1 && outcome.status === "refused" && busy) {
        // Other members may already be running. Retry here only when a fresh offer fits a
        // smaller guest on the same provider, with the same root and mount grants.
        const size = yield* Effect.result(beforeDeadline(request(() => maxSpanResources("member"))));
        const { cpus: sentCpus, memoryMiB: sentMemory } = submission;
        if (Result.isFailure(size) || Option.isNone(size.success) || remaining() <= 0 ||
            sentCpus === undefined || sentMemory === undefined ||
            self.registry.target(provider.id)?.url !== target.url) break;
        const cpus = Math.min(sentCpus, size.success.value.cpus);
        const memoryMiB = Math.min(sentMemory, size.success.value.memoryMiB);
        if (cpus === sentCpus && memoryMiB === sentMemory) break;
        submission = { ...submission, cpus, memoryMiB };
        resizes++;
        outcome = yield* submit();
      }
      if (outcome.status === "refused") {
        const why = outcome.reason.kind === "no-fit" ? outcome.reason.providers.map(entry => entry.why).join("; ") : outcome.reason.kind;
        // Waiting cannot change the provider's build.
        if (span && why.startsWith(spanWirePath)) {
          return finish({ status: "refused", reason: { kind: "no-fit", providers: [{ name: provider.name, state: "ready",
            why: "This provider's Fabric version relays Span streams in another format. Run the same version on every member and this client." }] } });
        }
        // Another Span may have won one provider while we hold another. Fail startup and
        // let the hub cancel its peers instead of requeuing this member in isolation.
        if (maxSpanResources && span && span.jobs.length > 1) {
          if (!resizes || outcome.reason.kind !== "no-fit") return finish(outcome);
          return finish({ ...outcome, reason: { ...outcome.reason, providers: outcome.reason.providers.map(provider => ({
            ...provider, why: `${provider.why} (after ${resizes} resized admission ${resizes === 1 ? "attempt" : "attempts"})`,
          })) } });
        }
        return retry("refused", why);
      }
      if (outcome.status === "done" || outcome.status === "killed") {
        const { receipt } = outcome;
        return finish({ ...outcome, receipt: { ...receipt, timings: { ...receipt.timings, queuedMs } } });
      }
      finish(outcome);
    }).pipe(Effect.ensuring(Effect.promise(async () => {
      try { await turn?.release(false); }
      finally { reserved.delete(reservation); }
    })));

    const queue = Effect.gen(function*() {
      // Attempts belong to this scope: the caller's abort interrupts them all, and a defect in one fails the schedule.
      const attempts = yield* FiberSet.make<void, never>();
      const failed = FiberSet.join(attempts);
      const mounted = [...pending.values()].flatMap(work => {
        const mounts = work.job.mounts?.filter(mount => !local?.has(mount.export));
        return mounts?.length ? [{ work, job: { ...work.job, mounts } }] : [];
      });
      if (mounted.length) {
        const placements = yield* beforeDeadline(self.#mountPlacement(mounted.map(entry => entry.job), () => views().filter(ready)));
        if (Option.isSome(placements)) mounted.forEach(({ work }, at) => {
          const placed = placements.value[at];
          if (!placed) return;
          const { refusal, mountable } = placed;
          work.mountable = mountable;
          if (!refusal) return;
          pending.delete(work.index);
          complete({ index: work.index, outcome: { status: "refused", reason: { kind: "mount-denied", ...refusal } }, refusals: [] });
        });
      }

      while (pending.size || reserved.size) {
        if (pending.size) {
          const observed = new Set([...reserved].filter(job => job.accepted));
          const probe = yield* beforeDeadline(Effect.match(request(() => self.registry.refresh({ waitForUnreachable: false })), {
            onSuccess: () => undefined, onFailure: error => errorMessage(error.cause) }));
          if (Option.isSome(probe)) probeFailure = probe.value;
          if (Option.isSome(probe) && probe.value === undefined) {
            const offers = views().filter(ready);
            const reservations = [...reserved].filter(job => !observed.has(job));
            for (const [index, work] of [...pending].sort(([a], [b]) => a - b)) {
              if (remaining() <= 0) break;
              const now = performance.now();
              const coolingDown = new Set([...work.retryAt].filter(([, until]) => until > now).map(([id]) => id));
              const { job, mountable } = work;
              const eligible = mountable ? offers.filter(view => mountable.has(view.capabilities.id)) : offers;
              const place = (blocked: ReadonlySet<ProviderId>) => placeFleetJob({ ...job, spanMember: !!span }, eligible, reservations, blocked, imageOnly);
              const turn = admission && (() => {
                const targets = new Map(eligible.flatMap(view => {
                  const id = view.capabilities.id;
                  return coolingDown.has(id) || job.where.kind === "provider" && job.where.id !== id ? [] : [[id, view] as const];
                }));
                const preferred = place(coolingDown);
                const spare = preferred && hasCpuRoom(preferred);
                const { cpus, memoryMiB, architecture, backend, network, root } = job;
                return admission.select({ cpus, memoryMiB, architecture, backend, network, root }, [...targets.keys()], (id, contender) => {
                  const view = targets.get(id);
                  return view !== undefined && fit(contender, view, view.offer).why === undefined;
                }, blocked => {
                  if (!blocked.size) return preferred;
                  const next = place(new Set([...coolingDown, ...blocked]));
                  return next && spare && next.offer.hostCpuPercent !== undefined && !hasCpuRoom(next) ? undefined : next;
                }, remaining);
              })();
              const placement = admission ? turn?.placement : place(coolingDown);
              if (!placement) continue;
              const { view, offer, cpus, memoryMiB } = placement;
              const reservation = { provider: view.capabilities.id, cpus, memoryMiB, accepted: false,
                preparingRoot: work.job.root !== undefined && !holdsRoot(work.job, offer) };
              pending.delete(index);
              reservations.push(reservation);
              reserved.add(reservation);
              yield* FiberSet.run(attempts, attempt(work, view, reservation, turn));
            }
          }
        }
        if (remaining() <= 0) {
          queueExpired = true;
          for (const work of pending.values()) expire(work);
          pending.clear();
          break;
        }
        // Place again when an attempt ends, or after a pause that lets offers and cool-downs change.
        yield* Effect.raceAllFirst([Effect.sleep(Math.max(0, Math.min(250, remaining()))), failed, ...Array.from(attempts, Fiber.await)]);
      }
      yield* Effect.raceFirst(FiberSet.awaitEmpty(attempts), failed);
    });
    await settle(Effect.scoped(queue), signal);
    signal?.throwIfAborted();

    return results;
  }
}
