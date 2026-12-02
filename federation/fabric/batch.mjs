/** Schedule independent commands at guest boundaries. A running guest keeps its memory on its provider. */
export async function runIndependent(providers, jobs, { signal } = {}) {
  if (!jobs.length) return [];
  const origins = new Set(providers.map(p => new URL(p.url).origin));
  if (origins.size !== providers.length) throw new TypeError("Select each physical provider once");
  for (const job of jobs) {
    if (job.options?.peers !== undefined || (job.options?.hosts !== undefined && job.options.hosts !== 1)) {
      throw new TypeError("An independent command needs a single host");
    }
  }
  signal?.throwIfAborted();
  const offers = await Promise.allSettled(providers.map(provider => provider.capabilities({ signal })));
  const queue = jobs.map((job, index) => ({ job, index }));
  const results = new Array(jobs.length);
  await Promise.all(providers.map(async (provider, index) => {
    const offer = offers[index];
    if (offer.status !== "fulfilled") return;
    const { limits, active } = offer.value;
    if (active >= limits.concurrency) return;
    // One guest may take all the provider's cores. Faster hosts pull the next fitting job first.
    while (queue.length && !signal?.aborted) {
      const next = queue.findIndex(({ job: { options } }) =>
        (options?.cpus ?? 1) <= limits.oneHostCpus && (options?.memoryMiB ?? 0) <= limits.maxMemoryMiB);
      if (next < 0) return;
      const [{ index, job }] = queue.splice(next, 1);
      try {
        const jobSignal = signal && job.options?.signal ? AbortSignal.any([signal, job.options.signal]) : signal ?? job.options?.signal;
        const value = await provider.run(job.command, job.args, { ...job.options, hosts: 1, signal: jobSignal });
        results[index] = { status: "fulfilled", value };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
        if (reason.name === "ProviderUnreachable" || reason.name === "ProviderDisconnected" || reason.status === 429) return;
      }
    }
  }));
  signal?.throwIfAborted();
  for (const { index } of queue) results[index] = { status: "rejected", reason: new Error("No available provider fits this command") };
  return results;
}
