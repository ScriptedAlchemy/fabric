import { normalize } from "node:path/posix";
import { runIndependent } from "./batch.mjs";

export async function openWorkspace(providers, { signal } = {}) {
  const byName = new Map();
  const offers = await Promise.all(providers.map(provider => provider.capabilities({ signal })));
  for (const [index, offer] of offers.entries()) {
    if (offer.backend !== "workspace" || !Array.isArray(offer.workspaces)) {
      throw new Error(`${providers[index].url} is not a workspace provider`);
    }
    const member = { provider: providers[index], tail: Promise.resolve() };
    for (const name of offer.workspaces) {
      if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
        throw new Error(`Invalid workspace name advertised by ${member.provider.url}`);
      }
      if (byName.has(name)) throw new Error(`Workspace ${name} has multiple providers`);
      byName.set(name, member);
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
      const member = byName.get(name);
      if (!member) throw new Error(`No provider owns workspace path ${cwd ?? "(missing)"}`);

      const execution = member.tail.then(async () => {
        cancellation?.throwIfAborted();
        const [result] = await runIndependent([member.provider], [{ command, args, options: { ...options, cwd: path, hosts: 1, cancelAndWait: true } }],
          { signal: cancellation });
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
      member.tail = execution.catch(() => {});
      if (!cancellation) return execution;
      return new Promise((resolve, reject) => {
        const abort = () => reject(cancellation.reason);
        cancellation.addEventListener("abort", abort, { once: true });
        execution.then(resolve, reject).finally(() => cancellation.removeEventListener("abort", abort));
      });
    },
  };
}
