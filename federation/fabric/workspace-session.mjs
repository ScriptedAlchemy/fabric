import { normalize } from "node:path/posix";

function workspaceQueue(provider, signal) {
  const queue = [];
  let budget, refreshing = false, running = 0;

  async function refresh() {
    refreshing = true;
    try {
      const { limits, active, freeCores } = await provider.capabilities({ signal });
      const capacity = freeCores ?? limits.oneHostCpus ?? limits.maxCpus;
      const availableSlots = limits.concurrency - active;
      const slots = active && freeCores === undefined ? Math.min(1, availableSlots) : availableSlots;
      budget = {
        cores: capacity, memoryMiB: limits.maxMemoryMiB, slots,
        defaultCpus: Math.max(1, Math.floor(capacity / Math.max(1, slots))),
      };
    } catch (error) {
      for (const work of queue.splice(0)) work.reject(error);
    } finally {
      refreshing = false;
      drain();
    }
  }

  async function execute(work, cpus) {
    budget.cores -= cpus;
    budget.slots--;
    running++;
    try {
      const result = await Promise.resolve().then(() => {
        work.options.signal?.throwIfAborted();
        return provider.run(work.command, work.args, { ...work.options, cpus });
      });
      work.resolve(result);
    } catch (error) {
      work.reject(error);
    } finally {
      running--;
      budget.cores += cpus;
      budget.slots++;
      if (!running) budget = undefined;
      drain();
    }
  }

  function drain() {
    if (!queue.length) {
      if (!running) budget = undefined;
      return;
    }
    if (!budget) {
      if (!refreshing) void refresh();
      return;
    }
    while (queue.length) {
      const work = queue[0];
      const cpus = work.options.cpus ?? budget.defaultCpus;
      const fits = cpus > 0 && cpus <= budget.cores && budget.slots > 0;
      if ((work.options.memoryMiB ?? 0) > budget.memoryMiB || (!running && !fits)) {
        queue.shift().reject(new Error("No available provider fits this command"));
      } else if (!fits) {
        break;
      } else {
        void execute(queue.shift(), cpus);
      }
    }
    if (!running) budget = undefined;
  }

  return (command, args, options) => {
    const { signal: cancellation, cpus } = options;
    cancellation?.throwIfAborted();
    if (cpus !== undefined && (!Number.isSafeInteger(cpus) || cpus < 1)) {
      throw new TypeError("cpus must be a positive integer");
    }
    const { promise, resolve, reject } = Promise.withResolvers();
    const work = { command, args, options, resolve, reject };
    if (cancellation) {
      const abort = () => {
        const index = queue.indexOf(work);
        if (index !== -1) queue.splice(index, 1);
        reject(cancellation.reason);
        drain();
      };
      cancellation.addEventListener("abort", abort, { once: true });
      const cleanup = () => cancellation.removeEventListener("abort", abort);
      promise.then(cleanup, cleanup);
    }
    queue.push(work);
    drain();
    return promise;
  };
}

export async function openWorkspace(providers, { signal } = {}) {
  const byName = new Map();
  const offers = await Promise.all(providers.map(provider => provider.capabilities({ signal })));
  for (const [index, offer] of offers.entries()) {
    if (offer.backend !== "workspace" || !Array.isArray(offer.workspaces)) {
      throw new Error(`${providers[index].url} is not a workspace provider`);
    }
    const provider = providers[index];
    const submit = workspaceQueue(provider, signal);
    for (const name of offer.workspaces) {
      if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
        throw new Error(`Invalid workspace name advertised by ${provider.url}`);
      }
      if (byName.has(name)) throw new Error(`Workspace ${name} has multiple providers`);
      byName.set(name, submit);
    }
  }
  if (!byName.size) throw new Error("The providers did not offer any workspaces");

  return {
    workspaces: [...byName.keys()].sort(),
    async run(command, args = [], options = {}) {
      const { cwd, signal: jobSignal } = options;
      const cancellation = signal && jobSignal ? AbortSignal.any([signal, jobSignal]) : signal ?? jobSignal;
      cancellation?.throwIfAborted();
      const path = typeof cwd === "string" && normalize(cwd);
      const name = path && /^\/workspace\/([^/]+)/.exec(path)?.[1];
      const submit = byName.get(name);
      if (!submit) throw new Error(`No provider owns workspace path ${cwd ?? "(missing)"}`);
      if (options.peers !== undefined) throw new TypeError("An independent command needs a single host");
      return submit(command, args, { ...options, cwd: path, hosts: 1, signal: cancellation, cancelAndWait: true });
    },
  };
}
