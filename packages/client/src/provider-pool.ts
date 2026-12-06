import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { parseJob, parseJobId } from "@fabric/contract";
import type { ExportName, GuestJob, JobEvent, JobId, JobOutcome, Mount, MountGrant, Offer, ProviderId, ProviderView, ReadyProviderView } from "@fabric/contract";
import { guestWorkingSetMiB, membershipBodyLimit, membershipWire } from "@fabric/contract/membership";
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
  /** Queue budget in milliseconds. Once dispatched, the provider controls the job's run deadline. */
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
  if (cpus > capabilities.limits.cores) return { why: `Admits up to ${capabilities.limits.cores} vCPUs per guest` };
  const declaredBudget = offer.freeGuestBudgetMiB;
  const workingSet = declaredBudget === undefined ? memoryMiB : guestWorkingSetMiB(memoryMiB);
  if (declaredBudget !== undefined && memoryMiB > declaredBudget) {
    return { why: `${Math.max(0, declaredBudget)} MiB unreserved in the declared guest RAM budget` };
  }
  if (offer.freeSlots < 1 || cpus > offer.freeCores || workingSet > offer.freeMemoryMiB) {
    return { why: `${Math.max(0, offer.freeSlots)} free slots, ${Math.max(0, offer.freeCores)} free cores, ${Math.max(0, offer.freeMemoryMiB)} MiB free` };
  }
  return { cpus, memoryMiB };
}

export function placeFleetJob(job: GuestJob, providers: readonly ReadyProviderView[],
  reserved: readonly Pick<Reservation, "provider" | "cpus" | "memoryMiB">[] = [], excluded: ReadonlySet<ProviderId> = new Set()) {
  return providers.flatMap(view => {
    const { id } = view.capabilities;
    if (excluded.has(id) || (job.where.kind === "provider" && job.where.id !== id) || job.where.kind === "here") return [];
    const offer = reserved.filter(reservation => reservation.provider === id).reduce((offer, job) => {
      const budget = offer.freeGuestBudgetMiB;
      const freeGuestBudgetMiB = budget === undefined ? undefined : budget - job.memoryMiB;
      const workingSet = budget === undefined ? job.memoryMiB : guestWorkingSetMiB(job.memoryMiB);
      return { ...offer, freeSlots: offer.freeSlots - 1, freeCores: offer.freeCores - job.cpus,
        freeMemoryMiB: Math.min(freeGuestBudgetMiB ?? Infinity, offer.freeMemoryMiB - workingSet),
        ...(freeGuestBudgetMiB !== undefined && { freeGuestBudgetMiB }),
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
  async #exports(names: readonly ExportName[]) {
    const key = this.#key;
    if (!key) throw new Error("A mounted fleet job needs the submitting provider's TLS key");
    const found = new Map<ExportName, Exporter[]>();
    for (const view of this.registry.list().filter(ready)) {
      const target = this.registry.target(view.capabilities.id);
      if (!target) continue;
      let listed: Awaited<ReturnType<typeof listFileExports>> = [];
      try { listed = await listFileExports(target, key); }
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

  async mountGrants(mounts: readonly Mount[], audience: ProviderId, job: JobId) {
    const { key, exports } = await this.#exports(mounts.map(mount => mount.export));
    const grants = [];
    for (const mount of mounts) {
      const exporter = exports.get(mount.export);
      if (typeof exporter !== "object") throw new Error(exporter ?? `unknown export ${mount.export}`);
      grants.push(await requestFileGrant(exporter.target, key, { export: mount.export, audience, job, mode: mount.mode }));
    }
    return grants;
  }

  /**
   * Restricts each mount job to providers that can receive a grant for every export it mounts.
   * Returns a refusal for a job that no ready provider, or not its pinned provider, may run.
   */
  async #mountPlacement(jobs: readonly GuestJob[], candidates: () => readonly ReadyProviderView[]) {
    const names = [...new Set(jobs.flatMap(job => job.mounts?.map(mount => mount.export) ?? []))];
    let exports: ReadonlyMap<ExportName, Exporter | string> | string;
    try {
      await this.registry.refresh();
      ({ exports } = await this.#exports(names));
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
    const views = () => this.registry.list().filter(view => allowed(view.state === "unreachable" ? view.id : view.capabilities.id));
    const mounted = [...pending.values()].filter(work => work.job.mounts?.length);
    if (mounted.length) {
      const placements = await this.#mountPlacement(mounted.map(work => work.job), () => views().filter(ready));
      mounted.forEach((work, at) => {
        const { refusal, mountable } = placements[at]!;
        work.mountable = mountable;
        if (!refusal) return;
        pending.delete(work.index);
        results[work.index] = { index: work.index, outcome: { status: "refused", reason: { kind: "mount-denied", ...refusal } }, refusals: [] };
      });
    }
    const active = new Map<Reservation, Promise<void>>();
    const deadline = new AbortController();
    const stopQueue = signal ? AbortSignal.any([deadline.signal, signal]) : deadline.signal;
    const stopRun = signal ?? new AbortController().signal;
    const timer = setTimeout(() => deadline.abort(), deadlineMs);
    let probeFailure: string | undefined;

    async function wait<T>(task: Promise<T>, stop: AbortSignal): Promise<T | undefined> {
      if (stop.aborted) return;
      const cancelled = Promise.withResolvers<undefined>();
      const abort = () => cancelled.resolve(undefined);
      stop.addEventListener("abort", abort, { once: true });
      try { return await Promise.race([task, cancelled.promise]); }
      finally { stop.removeEventListener("abort", abort); }
    }

    const dispatch = async (work: Queued, provider: ReturnType<typeof identity>, reserved: Reservation) => {
      const started = performance.now();
      const retry = (state: string, why: string) => {
        work.refusals.set(JSON.stringify([provider.id, state, why]), { provider: provider.id, name: provider.name, state, why });
        work.retryAt.set(provider.id, performance.now() + 500);
        pending.set(work.index, work);
      };
      let target, grant;
      try {
        target = this.registry.target(provider.id);
        if (!target) throw new Error("Provider is no longer ready");
        grant = await wait(this.#client.grant(provider.id, "guest-jobs"), stopQueue);
        if (!grant || stopQueue.aborted) { pending.set(work.index, work); return; }
        if (this.registry.target(provider.id)?.url !== target.url) throw new Error("Provider address changed before dispatch");
      } catch (error) {
        retry("pre-dispatch", message(error));
        return;
      }
      let submission: { readonly id: JobId; readonly grants: readonly MountGrant[] } | undefined;
      const requested = work.job.mounts;
      if (requested?.length) {
        const named = requested[0];
        if (!named) throw new Error("A mount is missing its export");
        const id = parseJobId(randomUUID());
        if (!id.ok) throw new Error(id.error.message);
        try {
          submission = { id: id.value, grants: await this.mountGrants(requested, provider.id, id.value) };
        } catch (error) {
          const why = message(error);
          results[work.index] = { index: work.index, provider, refusals: [...work.refusals.values()], elapsedMs: performance.now() - started,
            outcome: { status: "refused", reason: { kind: "mount-denied", export: named.export, why } } };
          return;
        }
      }
      const outcome = await runEnrolledGuest(target, grant, { ...work.job, cpus: reserved.cpus, memoryMiB: reserved.memoryMiB }, stopRun, event => {
        if (event.type === "accepted") reserved.accepted = true;
        try { onEvent?.(work.index, event); } catch { /* Observers do not control admission. */ }
      }, submission);
      if (outcome.status === "refused") {
        const why = outcome.reason.kind === "no-fit" ? outcome.reason.providers.map(entry => entry.why).join("; ") : outcome.reason.kind;
        retry("refused", why);
        return;
      }
      results[work.index] = { index: work.index, provider, outcome, refusals: [...work.refusals.values()], elapsedMs: performance.now() - started };
    };

    try {
      while (pending.size || active.size) {
        if (signal?.aborted) break;
        if (pending.size && !stopQueue.aborted) {
          const observed = new Set([...active.keys()].filter(job => job.accepted));
          const refreshed = await wait(this.registry.refresh().then(() => true, error => {
            probeFailure = message(error);
            return false;
          }), stopQueue);
          if (refreshed) {
            probeFailure = undefined;
            const offers = views().filter(ready);
            const reservations = [...active.keys()].filter(job => !observed.has(job));
            for (const [index, work] of [...pending].sort(([a], [b]) => a - b)) {
              if (stopQueue.aborted) break;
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
              active.set(reservation, dispatch(work, provider, reservation).finally(() => { active.delete(reservation); }));
            }
          }
        }
        if (stopQueue.aborted) break;
        if (pending.size || active.size) await wait(Promise.race([...active.values(), ...(pending.size ? [delay(250)] : [])]), stopQueue);
      }
      await Promise.all(active.values());
      signal?.throwIfAborted();
    } finally {
      clearTimeout(timer);
    }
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
