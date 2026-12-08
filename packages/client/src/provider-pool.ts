import { randomUUID } from "node:crypto";
import { Cause, Effect, Exit } from "effect";
import { parseJob, parseJobId } from "@fabric/contract";
import type { ExportName, GuestJob, JobEvent, JobId, JobOutcome, Mount, MountGrant, Offer, ProviderId, ProviderView, ReadyProviderView } from "@fabric/contract";
import { guestWorkingSetMiB, membershipBodyLimit, membershipWire, wasmGuestMaximumMiB } from "@fabric/contract/membership";
import type { ProviderAddress } from "@fabric/contract/membership";
import { membershipReply, pinnedRequest } from "@fabric/contract/membership-tls";
import type { IdentityKey } from "@fabric/contract/membership-tls";
import type { membershipClient } from "./discovery-enrollment.ts";
import type { ProviderRegistry } from "./discovery-registry.ts";
import { runEnrolledGuest } from "./enrolled-guest.ts";
import { listFileExports, requestFileGrant } from "./file-grants.ts";

interface Reservation {
  provider: ProviderId;
  cpus: number;
  memoryMiB: number;
  accepted: boolean;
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

interface ScheduleOptions {
  /** Queue budget in milliseconds. It bounds placement and pre-dispatch. Once the guest is submitted, the provider controls the run deadline. */
  deadlineMs?: number;
  signal?: AbortSignal;
  providers?: ReadonlySet<ProviderId>;
  onEvent?: (index: number, event: JobEvent) => void;
}

interface Exporter {
  readonly target: ProviderAddress;
  /** Providers that may receive grants, or "enrolled" for every member. Undefined when the exporter does not say. */
  readonly allow: "enrolled" | readonly ProviderId[] | undefined;
}

const ready = (view: ProviderView): view is ReadyProviderView => view.state === "ready";
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const interrupted = (cause: Cause.Cause<unknown>) => cause.reasons.length > 0 && cause.reasons.every(Cause.isInterruptReason);

/** Resolves undefined when the budget elapses or `signal` aborts. The loser releases its timer or abort listener. */
function bounded<A>(limitMs: number, signal: AbortSignal | undefined, task: (stop: AbortSignal) => Promise<A>) {
  if (limitMs <= 0 || signal?.aborted) return Effect.succeed<A | undefined>(undefined);
  const work = Effect.tryPromise({
    try: (stop: AbortSignal) => task(stop),
    catch: (cause: unknown) => cause,
  });
  const expired = Effect.sleep(limitMs).pipe(Effect.as<A | undefined>(undefined));
  return signal
    ? Effect.raceAllFirst([work, expired, whenAborted(signal).pipe(Effect.as<A | undefined>(undefined))])
    : Effect.raceAllFirst([work, expired]);
}

function whenAborted(signal: AbortSignal) {
  return Effect.callback<void>((resume, interrupt) => {
    if (signal.aborted || interrupt.aborted) {
      resume(Effect.void);
      return;
    }
    const abort = () => resume(Effect.void);
    signal.addEventListener("abort", abort, { once: true });
    interrupt.addEventListener("abort", () => signal.removeEventListener("abort", abort), { once: true });
  });
}

function waitProgress(limitMs: number, signal: AbortSignal | undefined, jobs: readonly Promise<void>[]) {
  const progress = jobs.length === 0 ? Effect.never : Effect.promise(() => Promise.race(jobs));
  const pause = Effect.raceAllFirst([Effect.sleep(Math.max(0, limitMs)), progress]);
  return signal === undefined ? pause : Effect.raceAllFirst([pause, whenAborted(signal)]);
}

const identity = ({ capabilities: { id, name } }: ReadyProviderView) => ({ id, name });
const defaultMemory = (maximum: number) => Math.min(2048, maximum);

function fit(job: GuestJob, view: ReadyProviderView, offer: Offer) {
  const { capabilities } = view;
  const cpus = job.cpus ?? 1;
  const memoryMiB = job.memoryMiB ?? defaultMemory(capabilities.limits.maxGuestMemoryMiB);
  const backends = capabilities.backends.filter(backend => backend.kind !== "process");
  if (!backends.some(backend => job.backend === undefined || job.backend === backend.kind)) {
    return { why: `No ${job.backend ?? "guest"} backend` };
  }
  if (memoryMiB > capabilities.limits.maxGuestMemoryMiB) return { why: `Admits up to ${capabilities.limits.maxGuestMemoryMiB} MiB per guest` };
  if (memoryMiB > wasmGuestMaximumMiB && (job.backend === "wasm" || job.mounts?.length || !backends.some(backend => backend.kind === "native-vm"))) {
    return { why: `Would run this job in a wasm guest, which takes at most ${wasmGuestMaximumMiB} MiB` };
  }
  if (cpus > capabilities.limits.cores) return { why: `Admits up to ${capabilities.limits.cores} vCPUs per guest` };
  const workingSet = guestWorkingSetMiB(memoryMiB);
  if (memoryMiB > offer.freeGuestBudgetMiB) {
    return { why: `${Math.max(0, offer.freeGuestBudgetMiB)} MiB unreserved in the declared guest RAM budget` };
  }
  const short = [
    offer.freeSlots < 1 && "0 free slots",
    cpus > offer.freeCores && `${Math.max(0, offer.freeCores)} free cores for ${cpus}`,
    workingSet > offer.freeMemoryMiB &&
      `${Math.max(0, offer.freeMemoryMiB)} MiB of live headroom above its memory floor for about ${workingSet} MiB`,
  ].filter(reason => typeof reason === "string");
  if (short.length) return { why: short.join(", ") };
  return { cpus, memoryMiB };
}

export function placeFleetJob(job: GuestJob, providers: readonly ReadyProviderView[],
  reserved: readonly Pick<Reservation, "provider" | "cpus" | "memoryMiB">[] = [], excluded: ReadonlySet<ProviderId> = new Set()) {
  return providers.flatMap(view => {
    const { id } = view.capabilities;
    if (excluded.has(id) || (job.where.kind === "provider" && job.where.id !== id) || job.where.kind === "here") return [];
    const offer = reserved.filter(reservation => reservation.provider === id).reduce((offer, job) => {
      const freeGuestBudgetMiB = offer.freeGuestBudgetMiB - job.memoryMiB;
      return { ...offer, freeSlots: offer.freeSlots - 1, freeCores: offer.freeCores - job.cpus,
        freeMemoryMiB: Math.min(freeGuestBudgetMiB, offer.freeMemoryMiB - guestWorkingSetMiB(job.memoryMiB)),
        freeGuestBudgetMiB,
      };
    }, view.offer);
    const resources = fit(job, view, offer);
    return resources.why === undefined ? [{ view, offer, ...resources }] : [];
  }).sort((a, b) => b.offer.freeSlots - a.offer.freeSlots || b.offer.freeCores - a.offer.freeCores ||
    b.offer.freeMemoryMiB - a.offer.freeMemoryMiB || a.view.capabilities.id.localeCompare(b.view.capabilities.id))[0];
}

export class EnrolledProviderPool {
  readonly registry: ProviderRegistry;
  readonly #client: ReturnType<typeof membershipClient>;
  readonly #key: IdentityKey | undefined;

  constructor(registry: ProviderRegistry, client: ReturnType<typeof membershipClient>, key?: IdentityKey) {
    this.registry = registry;
    this.#client = client;
    this.#key = key;
  }

  async sampleHost(id: ProviderId) {
    const target = this.registry.target(id);
    if (!target) throw new Error(`Provider ${id} is no longer ready`);
    const grant = await this.#client.grant(id, "discovery");
    const response = await pinnedRequest(target, "/v1/membership/host", { headers: { authorization: `Bearer ${grant}` } });
    return membershipReply(response, membershipWire.hostSample, membershipBodyLimit);
  }

  /** Finds the one ready provider publishing each export, and who may receive its grants. A string says why there is none. */
  async #exports(names: readonly ExportName[], signal?: AbortSignal) {
    const key = this.#key;
    if (!key) throw new Error("A mounted fleet job needs the submitting provider's TLS key");
    const found = new Map<ExportName, Exporter[]>();
    for (const view of this.registry.list().filter(ready)) {
      const target = this.registry.target(view.capabilities.id);
      if (!target) continue;
      let listed: Awaited<ReturnType<typeof listFileExports>> = [];
      try { listed = await listFileExports(target, key, signal); }
      catch (error) {
        if (!message(error).includes("HTTP 404")) throw error;
      }
      for (const item of listed) {
        if (names.includes(item.name)) found.set(item.name, [...found.get(item.name) ?? [], { target, allow: item.allow }]);
      }
    }
    return { key, exports: new Map(names.map((name): [ExportName, Exporter | string] => {
      const exporters = found.get(name) ?? [];
      return [name, exporters.length === 1 ? exporters[0]! :
        exporters.length === 0 ? `unknown export ${name}` : `Export ${name} is published by more than one provider`];
    })) };
  }

  async mountGrants(mounts: readonly Mount[], audience: ProviderId, job: JobId, signal?: AbortSignal) {
    const { key, exports } = await this.#exports(mounts.map(mount => mount.export), signal);
    const grants = [];
    for (const mount of mounts) {
      const exporter = exports.get(mount.export);
      if (typeof exporter !== "object") throw new Error(exporter ?? `unknown export ${mount.export}`);
      grants.push(await requestFileGrant(exporter.target, key, { export: mount.export, audience, job, mode: mount.mode }, signal));
    }
    return grants;
  }

  /**
   * Restricts each mount job to providers that can receive a grant for every export it mounts.
   * Returns a refusal for a job that no ready provider, or not its pinned provider, may run.
   */
  async #mountPlacement(jobs: readonly GuestJob[], candidates: () => readonly ReadyProviderView[], signal: AbortSignal) {
    const names = [...new Set(jobs.flatMap(job => job.mounts?.map(mount => mount.export) ?? []))];
    let exports: ReadonlyMap<ExportName, Exporter | string> | string;
    try {
      await this.registry.refresh();
      ({ exports } = await this.#exports(names, signal));
    } catch (error) { exports = message(error); }
    const known = new Map(this.registry.list().map(view => view.state === "unreachable" ? [view.id, view.name] : [view.capabilities.id, view.capabilities.name]));
    const named = (ids: readonly ProviderId[]) => ids.map(id => known.get(id) ?? id).join(", ");
    return jobs.map(job => {
      const limits: { export: ExportName; ids: readonly ProviderId[] }[] = [];
      for (const mount of job.mounts ?? []) {
        const exporter = typeof exports === "string" ? exports : exports.get(mount.export);
        if (typeof exporter !== "object") return { refusal: { export: mount.export, why: exporter ?? `unknown export ${mount.export}` } };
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
  }

  async schedule(jobs: readonly GuestJob[], { deadlineMs = 60_000, signal, providers, onEvent }: ScheduleOptions = {}): Promise<ScheduledJob[]> {
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 2_147_483_647) throw new RangeError("Invalid fleet queue deadline");
    const pending = new Map(jobs.map((job, index) => {
      const parsed = parseJob(job);
      if (!parsed.ok) throw new TypeError(`Job ${index + 1} ${parsed.error.path}: ${parsed.error.message}`);
      const value = parsed.value;
      if (value.isolation !== "guest" || value.where.kind === "here" || (value.memoryMiB ?? 64) < 64) {
        throw new TypeError(`Job ${index + 1} needs fleet guest placement and at least 64 MiB of RAM`);
      }
      return [index, { index, job: value, refusals: new Map<string, FleetDiagnostic>(), retryAt: new Map<ProviderId, number>(),
        mountable: undefined as ReadonlySet<ProviderId> | undefined }];
    }));
    type Queued = NonNullable<ReturnType<typeof pending.get>>;
    const results: ScheduledJob[] = [];
    const allowed = (id: ProviderId) => !providers || providers.has(id);
    const self = this;
    const views = () => self.registry.list().filter(view => allowed(view.state === "unreachable" ? view.id : view.capabilities.id));
    const deadlineAt = performance.now() + deadlineMs;
    const remaining = () => deadlineAt - performance.now();
    const stopRun = signal ?? new AbortController().signal;
    const tracked = new Map<Reservation, Promise<void>>();
    let probeFailure: string | undefined;
    const mounted = [...pending.values()].filter(work => work.job.mounts?.length);
    if (mounted.length && remaining() > 0 && !signal?.aborted) {
      const placements = await Effect.runPromise(bounded(remaining(), signal,
        stop => self.#mountPlacement(mounted.map(work => work.job), () => views().filter(ready), stop)));
      if (placements) mounted.forEach((work, at) => {
        const placed = placements[at];
        if (!placed) return;
        const { refusal, mountable } = placed;
        work.mountable = mountable;
        if (!refusal) return;
        pending.delete(work.index);
        results[work.index] = { index: work.index, outcome: { status: "refused", reason: { kind: "mount-denied", ...refusal } }, refusals: [] };
      });
    }

    const start = (work: Queued, provider: ReturnType<typeof identity>, reservation: Reservation) => {
      const started = performance.now();
      const attempt = Promise.withResolvers<void>();
      const retry = (state: string, why: string) => {
        work.refusals.set(JSON.stringify([provider.id, state, why]), { provider: provider.id, name: provider.name, state, why });
        work.retryAt.set(provider.id, performance.now() + 500);
        pending.set(work.index, work);
      };
      const park = () => pending.set(work.index, work);
      const fiber = Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        // The reservation lives until this attempt ends: pre-dispatch abandoned, or the guest settled.
        yield* Effect.acquireRelease(
          Effect.sync(() => { tracked.set(reservation, attempt.promise); return reservation; }),
          () => Effect.sync(() => { tracked.delete(reservation); }),
        );
        const target = self.registry.target(provider.id);
        if (!target) { retry("pre-dispatch", "Provider is no longer ready"); return; }
        const grantExit = yield* Effect.exit(bounded(remaining(), signal, stop => self.#client.grant(provider.id, "guest-jobs", stop)));
        if (Exit.isFailure(grantExit)) {
          if (interrupted(grantExit.cause)) park();
          else retry("pre-dispatch", message(Cause.squash(grantExit.cause)));
          return;
        }
        const grant = grantExit.value;
        if (!grant || signal?.aborted || remaining() <= 0) { park(); return; }
        if (self.registry.target(provider.id)?.url !== target.url) {
          retry("pre-dispatch", "Provider address changed before dispatch");
          return;
        }
        const id = parseJobId(randomUUID());
        if (!id.ok) return yield* Effect.die(new Error(id.error.message));
        let grants: readonly MountGrant[] = [];
        const requested = work.job.mounts;
        if (requested?.length) {
          const named = requested[0];
          if (!named) return yield* Effect.die(new Error("A mount is missing its export"));
          const granted = yield* Effect.exit(bounded(remaining(), signal, stop => self.mountGrants(requested, provider.id, id.value, stop)));
          if (Exit.isFailure(granted)) {
            if (interrupted(granted.cause) || signal?.aborted || remaining() <= 0) { park(); return; }
            results[work.index] = { index: work.index, provider, refusals: [...work.refusals.values()], elapsedMs: performance.now() - started,
              outcome: { status: "refused", reason: { kind: "mount-denied", export: named.export, why: message(Cause.squash(granted.cause)) } } };
            return;
          }
          if (granted.value === undefined || signal?.aborted || remaining() <= 0) { park(); return; }
          grants = granted.value;
        }
        if (signal?.aborted || remaining() <= 0) { park(); return; }
        const outcome = yield* Effect.promise(() => runEnrolledGuest(target, grant, { ...work.job, cpus: reservation.cpus, memoryMiB: reservation.memoryMiB }, stopRun, event => {
          if (event.type === "accepted") reservation.accepted = true;
          try { onEvent?.(work.index, event); } catch { /* Observers do not control admission. */ }
        }, { id: id.value, grants }));
        if (outcome.status === "refused") {
          const why = outcome.reason.kind === "no-fit" ? outcome.reason.providers.map(entry => entry.why).join("; ") : outcome.reason.kind;
          retry("refused", why);
          return;
        }
        results[work.index] = { index: work.index, provider, outcome, refusals: [...work.refusals.values()], elapsedMs: performance.now() - started };
      })));
      void fiber.then(() => attempt.resolve(), error => attempt.reject(error));
      return attempt.promise;
    };

    while (pending.size || tracked.size) {
      if (signal?.aborted) break;
      if (pending.size && remaining() > 0) {
        const observed = new Set([...tracked.keys()].filter(job => job.accepted));
        const refreshed = await Effect.runPromise(bounded(remaining(), signal, () => self.registry.refresh().then(() => true, error => {
          probeFailure = message(error);
          return false;
        })));
        if (refreshed) {
          probeFailure = undefined;
          const offers = views().filter(ready);
          const reservations = [...tracked.keys()].filter(job => !observed.has(job));
          for (const [index, work] of [...pending].sort(([a], [b]) => a - b)) {
            if (signal?.aborted || remaining() <= 0) break;
            const now = performance.now();
            const coolingDown = new Set([...work.retryAt].filter(([, until]) => until > now).map(([id]) => id));
            const { mountable } = work;
            const placement = placeFleetJob(work.job, mountable ? offers.filter(view => mountable.has(view.capabilities.id)) : offers,
              reservations, coolingDown);
            if (!placement) continue;
            const { view, cpus, memoryMiB } = placement;
            const provider = identity(view);
            const reservation = { provider: provider.id, cpus, memoryMiB, accepted: false };
            pending.delete(index);
            reservations.push(reservation);
            const attempt = start(work, provider, reservation);
            if (!tracked.has(reservation)) await attempt;
          }
        }
      }
      if (signal?.aborted || remaining() <= 0) break;
      if (pending.size || tracked.size) {
        await Effect.runPromise(Effect.exit(waitProgress(Math.min(250, remaining()), signal, [...tracked.values()])));
      }
    }
    await Promise.all([...tracked.values()]);
    signal?.throwIfAborted();
    for (const work of pending.values()) {
      const reason = views().map(view => view.state === "ready"
        ? { provider: view.capabilities.id, name: view.capabilities.name, state: view.state,
          why: work.job.where.kind === "provider" && work.job.where.id !== view.capabilities.id
            ? "Job is pinned to another provider" : work.mountable && !work.mountable.has(view.capabilities.id)
              ? "May not mount the job's exports" : fit(work.job, view, view.offer).why ?? "Queue deadline elapsed before admission" }
        : { provider: view.state === "unreachable" ? view.id : view.capabilities.id,
          name: view.state === "unreachable" ? view.name : view.capabilities.name, state: view.state,
          why: view.state === "unreachable" ? view.why : view.state === "incompatible"
            ? `Incompatible ${view.capability} versions (${view.reason.theirs.join(", ")})` : "Provider code is untrusted" });
      const diagnostics: FleetDiagnostic[] = [...reason];
      if (probeFailure || !reason.length) diagnostics.push({ name: "fabric", state: "unreachable", why: probeFailure ?? "No eligible providers discovered" });
      results[work.index] = { index: work.index, outcome: { status: "queued", reason: diagnostics }, refusals: [...work.refusals.values()] };
    }
    return results;
  }
}
