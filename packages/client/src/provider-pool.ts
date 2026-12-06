import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { parseJob, parseJobId } from "@fabric/contract";
import type { ExportName, GuestJob, JobEvent, JobId, JobOutcome, Mount, MountGrant, Offer, ProviderId, ProviderView, ReadyProviderView } from "@fabric/contract";
import { membershipBodyLimit, membershipWire } from "@fabric/contract/membership";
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

const ready = (view: ProviderView): view is ReadyProviderView => view.state === "ready";
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const identity = ({ capabilities: { id, name } }: ReadyProviderView) => ({ id, name });
const defaultMemory = (maximum: number) => Math.min(2048, maximum);

type ListedExport = Awaited<ReturnType<typeof listFileExports>>[number] & { target: ProviderAddress };
type MountSource = { mount: Mount; exporter: ListedExport };

function mountSources(mounts: readonly Mount[], exports: ReadonlyMap<ExportName, readonly ListedExport[]>) {
  const sources: MountSource[] = [];
  for (const mount of mounts) {
    const found = exports.get(mount.export) ?? [];
    if (found.length > 1) return { mount, why: `Export ${mount.export} is published by more than one provider` };
    const exporter = found[0];
    if (!exporter) return { mount, why: `unknown export ${mount.export}` };
    if (mount.mode === "rw" && exporter.mode === "ro") return { mount, why: "wrong mode" };
    sources.push({ mount, exporter });
  }
  return { sources };
}

function fit(job: GuestJob, view: ReadyProviderView, offer: Offer) {
  const { capabilities } = view;
  const cpus = job.cpus ?? 1;
  const memoryMiB = job.memoryMiB ?? defaultMemory(capabilities.limits.maxGuestMemoryMiB);
  if (job.mounts?.length && job.backend === "native-vm") return { why: "Fabric exports require Wasm" };
  const requiredBackend = job.mounts?.length ? "wasm" : job.backend;
  const backends = capabilities.backends.filter(backend => backend.kind !== "process");
  if (!backends.some(backend => requiredBackend === undefined || requiredBackend === backend.kind)) {
    return { why: `No ${requiredBackend ?? "guest"} backend` };
  }
  if (memoryMiB > capabilities.limits.maxGuestMemoryMiB) return { why: `Admits up to ${capabilities.limits.maxGuestMemoryMiB} MiB per guest` };
  if (cpus > capabilities.limits.cores) return { why: `Admits up to ${capabilities.limits.cores} vCPUs per guest` };
  if (offer.freeSlots < 1 || cpus > offer.freeCores || memoryMiB > offer.freeMemoryMiB) {
    return { why: `${Math.max(0, offer.freeSlots)} free slots, ${Math.max(0, offer.freeCores)} free cores, ${Math.max(0, offer.freeMemoryMiB)} MiB free` };
  }
  return { cpus, memoryMiB };
}

export function placeFleetJob(job: GuestJob, providers: readonly ReadyProviderView[],
  reserved: readonly Pick<Reservation, "provider" | "cpus" | "memoryMiB">[] = [], excluded: ReadonlySet<ProviderId> = new Set()) {
  return providers.flatMap(view => {
    const { id } = view.capabilities;
    if (excluded.has(id) || (job.where.kind === "provider" && job.where.id !== id) || job.where.kind === "here") return [];
    const offer = reserved.filter(reservation => reservation.provider === id).reduce((offer, job) => ({ ...offer,
      freeSlots: offer.freeSlots - 1, freeCores: offer.freeCores - job.cpus, freeMemoryMiB: offer.freeMemoryMiB - job.memoryMiB,
    }), view.offer);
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

  async #fileExports(key: IdentityKey, signal?: AbortSignal) {
    const lists = await Promise.all(this.registry.list().filter(ready).map(async view => {
      const target = this.registry.target(view.capabilities.id);
      if (!target) return [];
      return (await listFileExports(target, key, signal)).map(item => ({ ...item, target }));
    }));
    const exports = new Map<ExportName, ListedExport[]>();
    for (const item of lists.flat()) {
      const matches = exports.get(item.name);
      if (matches) matches.push(item);
      else exports.set(item.name, [item]);
    }
    return exports;
  }

  async #grantMounts(sources: readonly MountSource[], key: IdentityKey, audience: ProviderId, job: JobId, signal?: AbortSignal) {
    return Promise.all(sources.map(({ mount, exporter }) => requestFileGrant(exporter.target, key,
      { export: mount.export, audience, job, mode: mount.mode }, signal)));
  }

  async mountGrants(mounts: readonly Mount[], audience: ProviderId, job: JobId) {
    const key = this.#key;
    if (!key) throw new Error("A mounted fleet job needs the submitting provider's TLS key");
    const resolved = mountSources(mounts, await this.#fileExports(key));
    if (resolved.why !== undefined) throw new Error(resolved.why);
    return this.#grantMounts(resolved.sources, key, audience, job);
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
        mountDenials: new Map<ProviderId, string>() }];
    }));
    type Queued = NonNullable<ReturnType<typeof pending.get>>;
    const results: ScheduledJob[] = [];
    const active = new Map<Reservation, Promise<void>>();
    const deadline = new AbortController();
    const stopQueue = signal ? AbortSignal.any([deadline.signal, signal]) : deadline.signal;
    const stopRun = signal ?? new AbortController().signal;
    const timer = setTimeout(() => deadline.abort(), deadlineMs);
    let probeFailure: string | undefined;
    const allowed = (id: ProviderId) => !providers || providers.has(id);
    const views = () => this.registry.list().filter(view => allowed(view.state === "unreachable" ? view.id : view.capabilities.id));

    async function wait<T>(task: Promise<T>, stop: AbortSignal): Promise<T | undefined> {
      if (stop.aborted) return;
      const cancelled = Promise.withResolvers<undefined>();
      const abort = () => cancelled.resolve(undefined);
      stop.addEventListener("abort", abort, { once: true });
      try { return await Promise.race([task, cancelled.promise]); }
      finally { stop.removeEventListener("abort", abort); }
    }

    const refuseMount = (work: Queued, name: ExportName, why: string, provider?: ReturnType<typeof identity>) => {
      pending.delete(work.index);
      results[work.index] = { index: work.index, ...(provider && { provider }), refusals: [...work.refusals.values()],
        outcome: { status: "refused", reason: { kind: "mount-denied", export: name, why } } };
    };
    const dispatch = async (work: Queued, provider: ReturnType<typeof identity>, reserved: Reservation, sources: readonly MountSource[]) => {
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
      const first = sources[0];
      if (first && this.#key) {
        const id = parseJobId(randomUUID());
        if (!id.ok) throw new Error(id.error.message);
        try {
          submission = { id: id.value, grants: await this.#grantMounts(sources, this.#key, provider.id, id.value, stopQueue) };
        } catch (error) {
          const why = message(error);
          if (stopQueue.aborted) pending.set(work.index, work);
          else if (why === "wrong recipient" || why === "revoked member") retry("mount-denied", why);
          else refuseMount(work, first.mount.export, why, provider);
          return;
        }
        if (stopQueue.aborted) { pending.set(work.index, work); return; }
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
            let exports: Map<ExportName, ListedExport[]> | undefined;
            if (this.#key && [...pending.values()].some(work => work.job.mounts?.length)) {
              exports = await wait(this.#fileExports(this.#key, stopQueue).catch(error => {
                if (!stopQueue.aborted) probeFailure = `Could not list exports: ${message(error)}`;
                return undefined;
              }), stopQueue);
            }
            for (const [index, work] of [...pending].sort(([a], [b]) => a - b)) {
              if (stopQueue.aborted) break;
              const now = performance.now();
              const coolingDown = new Set([...work.retryAt].filter(([, until]) => until > now).map(([id]) => id));
              const mounts = work.job.mounts ?? [];
              let sources: readonly MountSource[] = [];
              if (mounts[0] && offers.length) {
                if (!this.#key) {
                  refuseMount(work, mounts[0].export, "A mounted fleet job needs the submitting provider's TLS key");
                  continue;
                }
                if (!exports) continue;
                const resolved = mountSources(mounts, exports);
                if (resolved.why !== undefined) {
                  refuseMount(work, resolved.mount.export, resolved.why);
                  continue;
                }
                sources = resolved.sources;
                work.mountDenials.clear();
                for (const { capabilities: { id } } of offers) {
                  const denied = sources.find(({ exporter }) => exporter.recipients && !exporter.recipients.includes(id));
                  if (denied) {
                    work.mountDenials.set(id, `Export ${denied.mount.export}: wrong recipient`);
                    coolingDown.add(id);
                  }
                }
              }
              const placement = placeFleetJob(work.job, offers, reservations, coolingDown);
              if (!placement) continue;
              const { view, cpus, memoryMiB } = placement;
              const provider = identity(view);
              const reservation = { provider: provider.id, cpus, memoryMiB, accepted: false };
              pending.delete(index);
              reservations.push(reservation);
              active.set(reservation, dispatch(work, provider, reservation, sources).finally(() => { active.delete(reservation); }));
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
            ? "Job is pinned to another provider" : work.mountDenials.get(view.capabilities.id) ??
              fit(work.job, view, view.offer).why ?? "Queue deadline elapsed before admission" }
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
