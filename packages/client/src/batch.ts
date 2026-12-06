import { admissionCapacityRefusal } from "./connect.ts";
import type { JobOptions, ProbeOptions, WorkspaceProvider } from "./connect.ts";
import { field } from "./wire.ts";
import type { LegacyCapabilities } from "./wire.ts";
import { checkRunOptions } from "./job-options.ts";

export interface BatchJob {
  command: string;
  args?: readonly string[];
  options?: JobOptions;
}

interface PendingJob {
  job: BatchJob;
  index: number;
  signal: AbortSignal | undefined;
  cpus: number | undefined;
  refusal?: unknown;
}

interface AvailableProvider<Result> {
  provider: WorkspaceProvider<Result>;
  limits: LegacyCapabilities["limits"];
  slots: number;
  capacity: number;
  available: number;
  memory: number;
  running: number;
  accepting: boolean;
}

/** Schedule independent commands at guest boundaries. A running guest keeps its memory on its provider. */
export async function runIndependent<Result>(providers: readonly WorkspaceProvider<Result>[], jobs: readonly BatchJob[],
  { signal }: ProbeOptions = {}): Promise<PromiseSettledResult<Result>[]> {
  if (!jobs.length) return [];
  const origins = new Set(providers.map(p => new URL(p.url).origin));
  if (origins.size !== providers.length) throw new TypeError("Select each physical provider once");
  for (const job of jobs) checkRunOptions(job.options ?? {});
  signal?.throwIfAborted();
  const queue: PendingJob[] = jobs.map((job, index) => {
    const cpus = job.options?.cpus;
    const jobSignal = signal && job.options?.signal ? AbortSignal.any([signal, job.options.signal]) : signal ?? job.options?.signal;
    return { job, index, signal: jobSignal, cpus: cpus !== undefined && Number.isSafeInteger(cpus) && cpus > 0 ? cpus : undefined };
  });
  const results = new Array<PromiseSettledResult<Result>>(jobs.length);
  const probes = new AbortController();
  const probeSignal = signal ? AbortSignal.any([probes.signal, signal]) : probes.signal;
  const offers: AvailableProvider<Result>[] = [];
  let discovering = providers.length, running = 0;
  let wake: (() => void) | undefined;
  const notify = () => wake?.();
  const signals = new Set([signal, ...jobs.map(job => job.options?.signal)].filter((signal): signal is AbortSignal => signal !== undefined));
  for (const signal of signals) signal.addEventListener("abort", notify);

  async function discover(provider: WorkspaceProvider<Result>) {
    try {
      const offer = await provider.capabilities({ signal: probeSignal });
      if (probeSignal.aborted) return;
      const memory = offer.freeMemoryMiB;
      if (memory !== undefined && (typeof memory !== "number" || !Number.isSafeInteger(memory) || memory < 0)) return;
      const { limits, active } = offer;
      // Older providers report occupied slots without saying how many CPUs those slots use.
      const slots = active && offer.freeCores === undefined ? Math.min(1, limits.concurrency - active) : limits.concurrency - active;
      const capacity = offer.freeCores ?? limits.oneHostCpus ?? Number.NaN;
      offers.push({ provider, limits, slots, capacity, available: capacity,
        memory: memory === undefined ? Infinity : memory, running: 0, accepting: true });
    } catch {
      // A failed probe does not prevent another provider from accepting work.
    } finally {
      discovering--;
      notify();
    }
  }

  const memoryFor = (work: PendingJob, offer: AvailableProvider<Result>) => work.job.options?.memoryMiB ?? Math.min(2048, offer.limits.maxMemoryMiB);
  async function run(offer: AvailableProvider<Result>, work: PendingJob) {
    const cores = work.cpus ?? offer.capacity, memory = memoryFor(work, offer);
    offer.available -= cores;
    offer.memory -= memory;
    offer.running++;
    running++;
    try {
      work.signal?.throwIfAborted();
      const { job, index } = work;
      const value = await offer.provider.run(job.command, job.args, { ...job.options, signal: work.signal });
      results[index] = { status: "fulfilled", value };
    } catch (error) {
      const reason: unknown = work.signal?.aborted ? work.signal.reason : error;
      if (!work.signal?.aborted && field(reason, admissionCapacityRefusal) === "primary") {
        // Only the client's marked pre-acceptance refusals are safe to replay.
        // Retire this stale offer so each job tries a provider at most once.
        offer.accepting = false;
        work.refusal = reason;
        queue.push(work);
      } else {
        results[work.index] = { status: "rejected", reason };
        if (field(reason, "name") === "ProviderUnreachable" || field(reason, "name") === "ProviderDisconnected" || field(reason, "status") === 429) offer.accepting = false;
      }
    } finally {
      offer.available += cores;
      offer.memory += memory;
      offer.running--;
      running--;
      notify();
    }
  }

  try {
    for (const provider of providers) void discover(provider);
    for (;;) {
      const changed = new Promise<void>(resolve => { wake = resolve; });
      let scheduled = false;
      for (let index = queue.length - 1; index >= 0; index--) {
        const work = queue[index]!;
        if (work.signal?.aborted) {
          results[work.index] = { status: "rejected", reason: work.signal.reason };
          queue.splice(index, 1);
        }
      }
      for (const offer of offers) {
        while (!signal?.aborted && offer.accepting && offer.running < offer.slots && offer.available > 0) {
          const next = queue.findIndex(work => {
            const memory = memoryFor(work, offer);
            return Number.isSafeInteger(memory) && memory >= 0 && (work.cpus ?? offer.capacity) <= offer.available &&
              memory <= Math.min(offer.limits.maxMemoryMiB, offer.memory);
          });
          if (next < 0) break;
          scheduled = true;
          // findIndex returned an index in this queue and no await intervened.
          void run(offer, queue.splice(next, 1)[0]!);
        }
      }
      if (!running) {
        if (!queue.length || signal?.aborted) break;
        // A synchronous refusal can requeue work after an offer was visited.
        if (scheduled) continue;
        if (!discovering) break;
      }
      await changed;
    }
    signal?.throwIfAborted();
    for (const { index, refusal } of queue) results[index] = { status: "rejected", reason: refusal ?? new Error("No available provider fits this command") };
    return results;
  } finally {
    probes.abort();
    for (const signal of signals) signal.removeEventListener("abort", notify);
  }
}

