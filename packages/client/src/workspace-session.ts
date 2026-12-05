import { normalize } from "node:path/posix";
import type { JobOptions, ProbeOptions, WorkspaceProvider } from "./contract-pending.ts";
import { checkRunOptions } from "./job-options.ts";

interface Budget {
  cores: number;
  memoryMiB: number;
  slots: number;
  defaultCpus: number;
}

interface Work<Result> {
  command: string;
  args: readonly string[];
  options: JobOptions;
  resolve(result: Result): void;
  reject(error: unknown): void;
}

type WorkspaceOptions = Omit<JobOptions, "cwd" | "user"> & { cwd: string; user?: never };

function workspaceQueue<Result>(provider: WorkspaceProvider<Result>, signal?: AbortSignal) {
  const queue: Work<Result>[] = [];
  let budget: Budget | undefined;
  let refreshing = false, running = 0;

  async function refresh() {
    refreshing = true;
    try {
      const { limits, active, freeCores } = await provider.capabilities({ signal });
      const capacity = freeCores ?? limits.oneHostCpus ?? limits.maxCpus ?? Number.NaN;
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

  async function execute(work: Work<Result>, cpus: number, slotBudget: Budget) {
    slotBudget.cores -= cpus;
    slotBudget.slots--;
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
      slotBudget.cores += cpus;
      slotBudget.slots++;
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
    for (let work; (work = queue[0]);) {
      const cpus = work.options.cpus ?? budget.defaultCpus;
      const fits = cpus > 0 && cpus <= budget.cores && budget.slots > 0;
      if ((work.options.memoryMiB ?? 0) > budget.memoryMiB || (!running && !fits)) {
        queue.shift();
        work.reject(new Error("No available provider fits this command"));
      } else if (!fits) {
        break;
      } else {
        queue.shift();
        void execute(work, cpus, budget);
      }
    }
    if (!running) budget = undefined;
  }

  return (command: string, args: readonly string[], options: JobOptions) => {
    const { signal: cancellation, cpus } = options;
    cancellation?.throwIfAborted();
    if (cpus !== undefined && (!Number.isSafeInteger(cpus) || cpus < 1)) {
      throw new TypeError("cpus must be a positive integer");
    }
    const { promise, resolve, reject } = Promise.withResolvers<Result>();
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

export async function openWorkspace<Result>(providers: readonly WorkspaceProvider<Result>[], { signal }: ProbeOptions = {}) {
  const byName = new Map<string, ReturnType<typeof workspaceQueue<Result>>>();
  const offers = await Promise.all(providers.map(async provider => ({ provider, offer: await provider.capabilities({ signal }) })));
  for (const { provider, offer } of offers) {
    if (offer.backend !== "workspace" || !Array.isArray(offer.workspaces)) {
      throw new Error(`${provider.url} is not a workspace provider`);
    }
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
    async run(command: string, args: readonly string[] | undefined, options: WorkspaceOptions) {
      checkRunOptions(options ?? {});
      const { cwd, signal: jobSignal } = options ?? {};
      const cancellation = signal && jobSignal ? AbortSignal.any([signal, jobSignal]) : signal ?? jobSignal;
      cancellation?.throwIfAborted();
      const path = typeof cwd === "string" && normalize(cwd);
      const name = path && /^\/workspace\/([^/]+)/.exec(path)?.[1];
      const submit = name ? byName.get(name) : undefined;
      if (!submit || path === false) throw new Error(`No provider owns workspace path ${cwd ?? "(missing)"}`);
      return submit(command, args ?? [], { ...options, cwd: path, signal: cancellation, cancelAndWait: true });
    },
  };
}
