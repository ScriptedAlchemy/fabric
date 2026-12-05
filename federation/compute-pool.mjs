import { remoteSnapshotInfo } from "./discovery.mjs";
import { admissionCapacityRefusal, submissionGuard } from "./fabric/client.mjs";
import { FabricUnavailableError } from "./fabric/errors.mjs";
import { checkRunOptions } from "./fabric/job-options.mjs";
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
  const members = new Map(), withdrawnFrom = new Map();
  const plugin = {
    name: "unkernel_compute_pool",
    registerRemote({ remote, origin }) {
      const previous = members.get(remote.name);
      withdrawnFrom.delete(remote.name);
      members.set(remote.name, { name: remote.name, entry: remote.entry, runtime: origin, lifetime: new AbortController() });
      previous?.lifetime.abort();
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

  async function discover(options = {}, excluded, firstFit = false) {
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
        const stop = AbortSignal.any([member.lifetime.signal, timeout, ...(probeSignal ? [probeSignal] : [])]);
        try {
          if (member.compute === undefined) {
            await untilAbort(() => member.runtime.preloadRemote([{ nameOrAlias: member.name,
              filter: () => false, share: false, depsRemote: false }]), stop);
          }
          if (!member.compute || members.get(member.name) !== member) continue;
          const checkMember = () => {
            stop.throwIfAborted();
            if (!current({ member })) throw new FabricUnavailableError("placement", "the provider no longer advertises compute");
          };
          const compute = await untilAbort(() => member.runtime.loadRemote(member.name + "/compute"), stop);
          const provider = await untilAbort(() => compute.open(async origin => {
            checkMember();
            const token = await credentialFor(origin, member.name);
            checkMember();
            return token;
          }), stop);
          checkMember();
          const origin = new URL(provider.url).origin;
          if (excluded?.has(origin)) continue;
          const advert = await untilAbort(() => provider.advert({ signal: stop }), stop);
          const offer = { member, name: member.name, provider, origin, advert };
          if (!current(offer)) continue;
          offers.push(offer);
          if (finished && !winner && advert?.freeCores >= options.cpus) {
            try { winner = selectProviders([offer], options); }
            catch (error) { if (error.capability !== "placement") throw error; }
            if (winner) finished.abort();
          }
        } catch (error) {
          signal?.throwIfAborted();
          if (finished?.signal.aborted) return;
          if (member.lifetime.signal.aborted) continue;
          failures.push(new Error("Could not query compute remote " + member.name, { cause: error }));
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(candidates.length, 16) }, probe));
    signal?.throwIfAborted();
    // A manifest may be replaced or withdrawn while its advert is in flight.
    return { offers: offers.filter(current), winner, failures };
  }
  async function plan(options = {}, excluded, firstFit = false) {
    const { offers, winner, failures } = await discover(options, excluded, firstFit);
    if (winner) return winner;
    try { return selectProviders(offers, options); }
    catch (error) {
      if (failures.length) error.cause = new AggregateError(failures, "Some compute providers did not return an offer");
      throw error;
    }
  }

  return {
    plugin,
    async plan(options) {
      const { member, ...offer } = await plan(options);
      return [offer];
    },
    remove(name) {
      const member = members.get(name);
      if (!members.delete(name)) return false;
      withdrawnFrom.set(name, member.runtime);
      member.lifetime.abort();
      return true;
    },
    add(name) {
      const host = withdrawnFrom.get(name);
      const remote = host?.options.remotes.find(remote => remote.name === name);
      if (!remote) return false;
      plugin.registerRemote({ remote, origin: host });
      return true;
    },
    async run(command, args = [], options = {}) {
      checkRunOptions(options);
      const excluded = new Set();
      const budget = Math.max(1, members.size);
      const firstFit = Number.isSafeInteger(options.cpus) && options.cpus > 0;
      let refusal;
      for (let attempt = 0; attempt < budget; attempt++) {
        let offer;
        try { offer = await plan(options, excluded, firstFit); }
        catch (error) {
          options.signal?.throwIfAborted();
          if (refusal && error.capability === "placement") throw refusal;
          throw error;
        }
        const withdrawn = new FabricUnavailableError("placement", "the selected provider was withdrawn before submission");
        const guard = {
          check() {
            options.signal?.throwIfAborted();
            if (!current(offer)) throw withdrawn;
          },
        };
        try {
          guard.check();
          return await offer.provider.run(command, args, { ...options, [submissionGuard]: guard });
        } catch (error) {
          options.signal?.throwIfAborted();
          if (error !== withdrawn) {
            if (error?.[admissionCapacityRefusal] !== "primary") throw error;
            excluded.add(offer.origin);
          }
          refusal = error;
        }
      }
      throw refusal;
    },
  };
}
