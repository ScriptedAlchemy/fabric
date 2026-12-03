import { remoteSnapshotInfo } from "./discovery.mjs";
import { selectProviders } from "./fabric/select-providers.mjs";

// Federation module loading cannot be cancelled. Stop waiting for a late manifest
// and check the signal again before opening credentials or contacting the provider.
function untilAbort(operation, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export function createComputePool({ runtime, credentialFor, probeTimeoutMs = 5000 }) {
  if (typeof credentialFor !== "function") throw new TypeError("A compute pool needs a credential resolver");
  if (!Number.isSafeInteger(probeTimeoutMs) || probeTimeoutMs < 1) throw new RangeError("probeTimeoutMs must be a positive integer");
  const members = new Map();
  const plugin = {
    name: "unkernel_compute_pool",
    registerRemote({ remote, origin }) {
      members.set(remote.name, { name: remote.name, entry: remote.entry, runtime: origin, compute: undefined });
    },
    afterLoadSnapshot(args) {
      const { name, entry, exposes } = remoteSnapshotInfo(args);
      const member = members.get(name);
      if (member && member.runtime === args.host && member.entry === entry) member.compute = exposes.includes("compute");
      return args;
    },
  };

  if (runtime) {
    if (runtime.options.plugins.some(existing => existing.name === plugin.name)) throw new Error("This Federation runtime already has a compute pool");
    runtime.registerPlugins([plugin]);
    for (const remote of runtime.options.remotes) plugin.registerRemote({ remote, origin: runtime });
  }

  async function plan(options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    const candidates = Array.from(members.values()).filter(member => member.compute !== false);
    const queue = candidates.values();
    const offers = [], failures = [];
    async function probe() {
      for (const member of queue) {
        signal?.throwIfAborted();
        const timeout = AbortSignal.timeout(probeTimeoutMs);
        const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
        try {
          if (member.compute === undefined) {
            await untilAbort(member.runtime.preloadRemote([{ nameOrAlias: member.name,
              filter: () => false, share: false, depsRemote: false }]), stop);
          }
          if (!member.compute || members.get(member.name) !== member) continue;
          const compute = await untilAbort(member.runtime.loadRemote(member.name + "/compute"), stop);
          const provider = await untilAbort(compute.open(origin => {
            stop.throwIfAborted();
            return credentialFor(origin, member.name);
          }), stop);
          const advert = await untilAbort(provider.advert({ signal: stop }), stop);
          offers.push({ member, name: member.name, provider, origin: new URL(provider.url).origin, advert });
        } catch (error) {
          signal?.throwIfAborted();
          failures.push(new Error("Could not query compute remote " + member.name, { cause: error }));
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(candidates.length, 16) }, probe));
    signal?.throwIfAborted();
    // A manifest may be replaced or withdrawn while its advert is in flight.
    const available = offers.filter(({ member }) => members.get(member.name) === member)
      .map(({ member, ...offer }) => offer);
    try { return selectProviders(available, options); }
    catch (error) {
      if (failures.length) error.cause = new AggregateError(failures, "Some compute providers did not return an offer");
      throw error;
    }
  }

  return {
    plugin, plan,
    remove(name) { return members.delete(name); },
    async run(command, args = [], options = {}) {
      if (options.peers !== undefined) throw new TypeError("Use provider.run to select peers explicitly");
      const [primary, ...rest] = await plan(options);
      const peers = rest.map(({ provider, cpus }) =>
        options.cpus !== undefined && primary.advert.peerCpuGrants ? { url: provider.url, cpus } : provider);
      return primary.provider.run(command, args, { ...options, hosts: rest.length + 1, ...(peers.length && { peers }) });
    },
  };
}
