import type { JobOptions, ProbeOptions, WorkspaceProvider } from "./connect.ts";

export interface BatchJob {
  command: string;
  args?: readonly string[];
  options?: JobOptions;
}
import { field } from "./wire.ts";
import { checkRunOptions } from "./job-options.ts";

/** Schedule independent commands at guest boundaries. A running guest keeps its memory on its provider. */
export async function runIndependent<Result>(providers: readonly WorkspaceProvider<Result>[], jobs: readonly BatchJob[],
  { signal }: ProbeOptions = {}): Promise<PromiseSettledResult<Result>[]> {
  if (!jobs.length) return [];
  const origins = new Set(providers.map(p => new URL(p.url).origin));
  if (origins.size !== providers.length) throw new TypeError("Select each physical provider once");
  for (const job of jobs) checkRunOptions(job.options ?? {});
  signal?.throwIfAborted();
  const queue = jobs.map((job, index) => {
    const cpus = job.options?.cpus;
    return { job, index, cpus: cpus !== undefined && Number.isSafeInteger(cpus) && cpus > 0 ? cpus : undefined };
  });
  const results = new Array<PromiseSettledResult<Result>>(jobs.length);
  const probes = new AbortController();
  const probeSignal = signal ? AbortSignal.any([probes.signal, signal]) : probes.signal;
  await Promise.all(providers.map(async provider => {
    let offer;
    try { offer = await provider.capabilities({ signal: probeSignal }); } catch { return; }
    const { limits, active } = offer;
    // Older providers report occupied slots without saying how many CPUs those slots use.
    const slots = active && offer.freeCores === undefined ? Math.min(1, limits.concurrency - active) : limits.concurrency - active;
    const capacity = offer.freeCores ?? limits.oneHostCpus ?? Number.NaN;
    let available = capacity, running = 0, accepting = true;
    let wake: (() => void) | undefined;
    async function run({ index, job }: (typeof queue)[number], cores: number) {
      available -= cores;
      running++;
      try {
        const jobSignal = signal && job.options?.signal ? AbortSignal.any([signal, job.options.signal]) : signal ?? job.options?.signal;
        const value = await provider.run(job.command, job.args, { ...job.options, signal: jobSignal });
        results[index] = { status: "fulfilled", value };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
        if (field(reason, "name") === "ProviderUnreachable" || field(reason, "name") === "ProviderDisconnected" || field(reason, "status") === 429) accepting = false;
      } finally {
        available += cores;
        running--;
        wake?.();
      }
    }
    while (true) {
      const next = accepting && !signal?.aborted && running < slots && available > 0
        ? queue.findIndex(({ job: { options }, cpus }) => (cpus ?? capacity) <= available &&
          (options?.memoryMiB ?? 0) <= limits.maxMemoryMiB)
        : -1;
      if (next >= 0) {
        // findIndex returned an index in this queue and no await intervened.
        const work = queue.splice(next, 1)[0]!;
        if (!queue.length) probes.abort();
        void run(work, work.cpus ?? capacity);
      } else if (running) {
        await new Promise<void>(resolve => { wake = resolve; });
      } else return;
    }
  }));
  signal?.throwIfAborted();
  for (const { index } of queue) results[index] = { status: "rejected", reason: new Error("No available provider fits this command") };
  return results;
}
