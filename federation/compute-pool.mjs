import { remoteSnapshotInfo } from "./discovery.mjs";
import { admissionCapacityRefusal } from "./fabric/client.mjs";
import { FabricUnavailableError } from "./fabric/errors.mjs";
import { selectProviders } from "./fabric/select-providers.mjs";

// Federation module loading cannot be cancelled. Stop waiting for a late manifest
// and check the signal again before opening credentials or contacting the provider.
function untilAbort(start, signal) {
  signal.throwIfAborted();
  let abort;
  return new Promise((resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(start()).then(resolve, reject);
  }).finally(() => signal.removeEventListener("abort", abort));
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

  const current = ({ member }) => members.get(member.name) === member && member.compute !== false;

  async function plan(options = {}, excluded, firstFit = false) {
    const { signal } = options;
    signal?.throwIfAborted();
    const candidates = Array.from(members.values()).filter(member => member.compute !== false);
    const queue = candidates.values();
    const offers = [], failures = [];
    const finished = firstFit ? new AbortController() : undefined;
    const probeSignal = signal && finished ? AbortSignal.any([signal, finished.signal]) : signal ?? finished?.signal;
    let winner;
    async function probe() {
      for (const member of queue) {
        signal?.throwIfAborted();
        if (finished?.signal.aborted) return;
        const timeout = AbortSignal.timeout(probeTimeoutMs);
        const stop = probeSignal ? AbortSignal.any([probeSignal, timeout]) : timeout;
        try {
          if (member.compute === undefined) {
            await untilAbort(() => member.runtime.preloadRemote([{ nameOrAlias: member.name,
              filter: () => false, share: false, depsRemote: false }]), stop);
          }
          if (!member.compute || members.get(member.name) !== member) continue;
          const compute = await untilAbort(() => member.runtime.loadRemote(member.name + "/compute"), stop);
          const provider = await untilAbort(() => compute.open(origin => {
            stop.throwIfAborted();
            return credentialFor(origin, member.name);
          }), stop);
          const origin = new URL(provider.url).origin;
          if (excluded?.has(origin)) continue;
          const advert = await untilAbort(() => provider.advert({ signal: stop }), stop);
          const offer = { member, name: member.name, provider, origin, advert };
          if (!current(offer)) continue;
          offers.push(offer);
          if (finished && !winner && advert?.freeCores >= options.cpus) {
            try { winner = selectProviders([offer], { ...options, hosts: 1 }); }
            catch (error) { if (error.capability !== "placement") throw error; }
            if (winner) finished.abort();
          }
        } catch (error) {
          signal?.throwIfAborted();
          if (finished?.signal.aborted) return;
          failures.push(new Error("Could not query compute remote " + member.name, { cause: error }));
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(candidates.length, 16) }, probe));
    signal?.throwIfAborted();
    // A manifest may be replaced or withdrawn while its advert is in flight.
    if (winner) return winner;
    try { return selectProviders(offers.filter(current), options); }
    catch (error) {
      if (failures.length) error.cause = new AggregateError(failures, "Some compute providers did not return an offer");
      throw error;
    }
  }

  return {
    plugin,
    async plan(options) { return (await plan(options)).map(({ member, ...offer }) => offer); },
    remove(name) { return members.delete(name); },
    async run(command, args = [], options = {}) {
      if (options.peers !== undefined) throw new TypeError("Use provider.run to select peers explicitly");
      const excluded = new Set(), tried = new Set();
      const budget = Math.max(1, members.size);
      const firstFit = Number.isSafeInteger(options.cpus) && options.cpus > 0 &&
        (options.hosts === undefined || options.hosts === "auto" || options.hosts === 1);
      let refusal;
      for (let attempt = 0; attempt < budget; attempt++) {
        let layout;
        try { layout = await plan(options, excluded, firstFit); }
        catch (error) {
          options.signal?.throwIfAborted();
          if (refusal && error.capability === "placement") throw refusal;
          throw error;
        }
        options.signal?.throwIfAborted();
        if (!layout.every(current)) {
          refusal ??= new FabricUnavailableError("placement", "a selected provider was withdrawn before submission");
          continue;
        }
        const key = JSON.stringify(layout.map(({ origin, cpus }) => [origin, cpus]));
        if (tried.has(key)) throw refusal;
        tried.add(key);
        const [primary, ...rest] = layout;
        const peers = rest.map(({ provider, cpus }) =>
          options.cpus !== undefined && primary.advert.peerCpuGrants ? { url: provider.url, cpus } : provider);
        try {
          return await primary.provider.run(command, args, { ...options, hosts: layout.length, ...(peers.length && { peers }) });
        } catch (error) {
          options.signal?.throwIfAborted();
          if (error?.[admissionCapacityRefusal] === "primary") excluded.add(primary.origin);
          else if (error?.[admissionCapacityRefusal] === "secondary" && rest.length) {
            const peer = rest.length === 1 ? rest[0] : rest.find(p => p.origin === error.refusedProvider);
            // Older primaries omit the refusing peer. Reprobe the group and require a different layout.
            if (peer) excluded.add(peer.origin);
          } else throw error;
          refusal = error;
        }
      }
      throw refusal;
    },
  };
}
