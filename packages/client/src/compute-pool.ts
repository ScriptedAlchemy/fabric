import { remoteSnapshotInfo } from "./discovery.ts";
import { admissionCapacityRefusal, submissionGuard } from "./connect.ts";
import { FabricUnavailableError } from "./errors.ts";
import { checkRunOptions } from "./job-options.ts";
import { selectProviders } from "./select-providers.ts";
import type { ModuleFederation, ModuleFederationRuntimePlugin } from "@module-federation/runtime";
import type { ComputeClient, ProviderRunOptions } from "./connect.ts";
import type { JobOptions } from "./connect.ts";
import type { ProviderAdvert } from "./wire.ts";
import { field } from "./wire.ts";

export interface ComputePoolOptions {
  runtime?: ModuleFederation;
  credentialFor(origin: string, name: string): string | Promise<string>;
  probeTimeoutMs?: number;
}

interface ComputeRemote {
  open(credential: (origin: string) => Promise<string>): Promise<Pick<ComputeClient, "url" | "advert" | "run">>;
}

interface Member {
  name: string;
  entry: string | undefined;
  runtime: ModuleFederation;
  lifetime: AbortController;
  compute?: boolean;
}

interface Offer {
  member: Member;
  name: string;
  provider: Awaited<ReturnType<ComputeRemote["open"]>>;
  origin: string;
  advert: ProviderAdvert;
}

type Selected = Offer & { cpus: number };

export interface ComputePool {
  plugin: Required<Pick<ModuleFederationRuntimePlugin, "name" | "registerRemote" | "afterLoadSnapshot">>;
  plan(options?: JobOptions): Promise<Omit<Selected, "member">[]>;
  remove(name: string): boolean;
  add(name: string): boolean;
  run: ComputeClient["run"];
}

// Federation module loading cannot be cancelled. Stop waiting for a late manifest
// and check the signal again before opening credentials or contacting the provider.
function untilAbort<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void;
  return new Promise<T>((resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(start()).then(resolve, reject);
  }).finally(() => signal.removeEventListener("abort", abort));
}

export function createComputePool({ runtime, credentialFor, probeTimeoutMs = 5000 }: ComputePoolOptions): ComputePool {
  if (typeof credentialFor !== "function") throw new TypeError("A compute pool needs a credential resolver");
  if (!Number.isSafeInteger(probeTimeoutMs) || probeTimeoutMs < 1) throw new RangeError("probeTimeoutMs must be a positive integer");
  const members = new Map<string, Member>(), withdrawnFrom = new Map<string, ModuleFederation>();
  const plugin = {
    name: "unkernel_compute_pool",
    registerRemote(args) {
      const { remote, origin } = args;
      const previous = members.get(remote.name);
      withdrawnFrom.delete(remote.name);
      members.set(remote.name, { name: remote.name, entry: "entry" in remote ? remote.entry : undefined, runtime: origin, lifetime: new AbortController() });
      previous?.lifetime.abort();
      return args;
    },
    afterLoadSnapshot(args) {
      const { name, entry, exposes } = remoteSnapshotInfo(args);
      const member = members.get(name);
      if (member && member.runtime === args.host && member.entry === entry) member.compute = exposes.includes("compute");
      return args;
    },
  } satisfies ModuleFederationRuntimePlugin;

  if (runtime) {
    if (runtime.options.plugins.some(existing => existing.name === plugin.name)) throw new Error("This Federation runtime already has a compute pool");
    runtime.registerPlugins([plugin]);
    for (const remote of runtime.options.remotes) plugin.registerRemote({ remote, origin: runtime });
  }

  const current = ({ member }: { member: Member }) => members.get(member.name) === member && member.compute !== false;

  async function discover(options: JobOptions = {}, excluded?: ReadonlySet<string>, firstFit = false) {
    const { signal } = options;
    signal?.throwIfAborted();
    const candidates = Array.from(members.values()).filter(member => member.compute !== false);
    const queue = candidates.values();
    const offers: Offer[] = [], failures: Error[] = [];
    const finished = firstFit ? new AbortController() : undefined;
    const probeSignal = signal && finished ? AbortSignal.any([signal, finished.signal]) : signal ?? finished?.signal;
    let winner: Selected | undefined;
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
          const compute = await untilAbort(() => member.runtime.loadRemote<ComputeRemote>(member.name + "/compute"), stop);
          if (typeof compute?.open !== "function") throw new TypeError("The compute expose has no open() method");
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
          if (finished && !winner && options.cpus !== undefined && advert?.freeCores >= options.cpus) {
            try { winner = selectProviders([offer], options); }
            catch (error) { if (field(error, "capability") !== "placement") throw error; }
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
  async function plan(options: JobOptions = {}, excluded?: ReadonlySet<string>, firstFit = false) {
    const { offers, winner, failures } = await discover(options, excluded, firstFit);
    if (winner) return winner;
    try { return selectProviders(offers, options); }
    catch (error) {
      if (failures.length && error instanceof Error) error.cause = new AggregateError(failures, "Some compute providers did not return an offer");
      throw error;
    }
  }

  return {
    plugin,
    async plan(options?: JobOptions) {
      const { member, ...offer } = await plan(options);
      return [offer];
    },
    remove(name: string) {
      const member = members.get(name);
      if (!member || !members.delete(name)) return false;
      withdrawnFrom.set(name, member.runtime);
      member.lifetime.abort();
      return true;
    },
    add(name: string) {
      const host = withdrawnFrom.get(name);
      const remote = host?.options.remotes.find(remote => remote.name === name);
      if (!host || !remote) return false;
      plugin.registerRemote({ remote, origin: host });
      return true;
    },
    async run(command: string, args: readonly string[] = [], options: ProviderRunOptions = {}) {
      checkRunOptions(options);
      const excluded = new Set<string>();
      const budget = Math.max(1, members.size);
      const firstFit = options.cpus !== undefined && Number.isSafeInteger(options.cpus) && options.cpus > 0;
      let refusal: unknown;
      for (let attempt = 0; attempt < budget; attempt++) {
        let offer;
        try { offer = await plan(options, excluded, firstFit); }
        catch (error) {
          options.signal?.throwIfAborted();
          if (refusal && field(error, "capability") === "placement") throw refusal;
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
            if (field(error, admissionCapacityRefusal) !== "primary") throw error;
            excluded.add(offer.origin);
          }
          refusal = error;
        }
      }
      throw refusal;
    },
  };
}
