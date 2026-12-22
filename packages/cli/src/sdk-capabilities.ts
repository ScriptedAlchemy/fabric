import { isDeepStrictEqual } from "node:util";
import { join, resolve } from "node:path";
import { untilAbort } from "@fabric/client/abort";
import { parsePins } from "@fabric/client/release/cache";
import { createReleaseHost } from "@fabric/client/release/remotes";
import type { FabricRemotesOptions } from "@fabric/client/release/remotes";
import { ReleaseRefused } from "@fabric/client/release/refusal";
import type { ArtifactTask, ProviderCapabilities, ProviderId, PublisherId, Sha256 } from "@fabric/contract";
import type { ReleasePin } from "@fabric/client/release/cache";
import type { BeforeDispatch, BeforeTaskCall } from "./remote-task.ts";
import { discoverMembership } from "./enrollment.ts";
import { adoptProviderRelease, namedProvider, providerManifest } from "./remote-origin.ts";

export interface FabricReleaseOptions {
  readonly pins: FabricRemotesOptions["pins"];
  /** Local sealed Module Federation directories for session imports, keyed by artifact manifest digest. */
  readonly directories?: Readonly<Record<string, string>>;
  readonly cache?: string;
  readonly beforeCall?: BeforeTaskCall;
  readonly beforeDispatch?: BeforeDispatch;
}

export interface CapabilityOrigin {
  readonly providerId: ProviderId;
  readonly providerName: string;
  readonly publisher: PublisherId;
  readonly artifactManifest: Sha256;
  readonly expose: string;
  readonly contractVersion: number;
  readonly task?: ArtifactTask;
}

export interface CapabilityAdvertisement extends CapabilityOrigin {
  readonly name: string;
}

export interface CapabilityLoadOptions {
  readonly signal?: AbortSignal;
  readonly from?: string;
}

export interface LoadedCapability<T> {
  readonly module: T;
  readonly origin: CapabilityOrigin;
}

interface ObservedCapability {
  readonly ad: CapabilityAdvertisement;
  module?: unknown;
}

type Membership = Awaited<ReturnType<typeof discoverMembership>>;

export function readyProviders({ registry }: Membership) {
  return registry.list().flatMap(view => view.state === "ready" ? [view.capabilities] : [])
    .sort((a, b) => a.id.localeCompare(b.id, "en"));
}

export function advertisedRelease(provider: ProviderCapabilities, pin: ReleasePin) {
  return provider.publishedReleases?.find(release =>
    release.artifactManifest === pin.artifactManifest && release.publisher === pin.publisher);
}

export function discoverCapabilities(home: string, options?: FabricReleaseOptions) {
  const pins = parsePins(options?.pins ?? []);
  const cache = resolve(options?.cache ?? join(home, "release-cache"));
  let observed = new Map<string, ObservedCapability>();
  const runtimes = new Map<string, ReturnType<typeof createReleaseHost>>();

  async function catalog(signal: AbortSignal) {
    const membership = await untilAbort(() => discoverMembership(home), signal);
    const providers = readyProviders(membership);
    const ads: CapabilityAdvertisement[] = pins.flatMap(pin => providers.flatMap(provider => {
      const release = advertisedRelease(provider, pin);
      if (release === undefined) return [];
      return Object.entries(release.capabilities).sort(([a], [b]) => a.localeCompare(b, "en"))
        .flatMap(([name, capability]) => capability === undefined ? [] : [{ name, providerId: provider.id,
          providerName: provider.name, publisher: release.publisher, artifactManifest: release.artifactManifest,
          expose: capability.expose, contractVersion: capability.contract, ...(capability.task && { task: capability.task }) }]);
    }));
    const current = new Map<string, ObservedCapability>();
    for (const ad of ads) {
      const key = JSON.stringify(ad);
      current.set(key, observed.get(key) ?? { ad });
    }
    observed = current;
    return { membership, entries: [...current.values()] };
  }

  function noRelease(name: string, contractVersion: number) {
    return new ReleaseRefused("unknown-capability", { capability: name,
      message: `No ready provider advertises an approved release for ${name} at contract version ${contractVersion}.` });
  }

  return {
    async list(signal: AbortSignal): Promise<readonly CapabilityAdvertisement[]> {
      signal.throwIfAborted();
      if (pins.length === 0) return [];
      const { entries } = await catalog(signal);
      signal.throwIfAborted();
      return entries.map(({ ad }) => structuredClone(ad));
    },
    async tasks(from: string | undefined, signal: AbortSignal, name?: string) {
      if (!pins.length) return [];
      const { membership, entries } = await catalog(signal);
      const provider = from === undefined ? undefined : namedProvider(membership, from);
      const verified = new Map<string, ReturnType<typeof providerManifest>>();
      const tasks: (CapabilityAdvertisement & { readonly task: ArtifactTask })[] = [];
      for (const { ad } of entries) {
        if ((name !== undefined && ad.name !== name) || !ad.task || ad.contractVersion !== 1 || (provider && provider.id !== ad.providerId)) continue;
        const key = ad.providerId + "@" + ad.artifactManifest;
        let manifest = verified.get(key);
        if (!manifest) {
          manifest = providerManifest(membership, ad.providerId, home, ad, signal);
          verified.set(key, manifest);
        }
        const sealed = (await manifest).capabilities[ad.name];
        if (!sealed?.task || sealed.expose !== ad.expose || sealed.contract !== ad.contractVersion || !isDeepStrictEqual(sealed.task, ad.task)) {
          throw new ReleaseRefused("invalid-manifest", { message: "Advertised task differs from the pinned manifest: " + ad.name });
        }
        tasks.push(structuredClone({ ...ad, task: sealed.task }));
      }
      return tasks;
    },
    async load<T>(name: string, contractVersion: number, from: string | undefined, signal: AbortSignal, expected?: Sha256): Promise<LoadedCapability<T>> {
      signal.throwIfAborted();
      if (!Number.isSafeInteger(contractVersion) || contractVersion < 1) throw new TypeError("Provide a positive integer contract version.");
      if (pins.length === 0) throw noRelease(name, contractVersion);
      const { membership, entries } = await catalog(signal);
      signal.throwIfAborted();
      const provider = from === undefined ? undefined : namedProvider(membership, from);
      const entry = entries.find(({ ad }) => ad.name === name && ad.contractVersion === contractVersion &&
        (provider === undefined || ad.providerId === provider.id) && (expected === undefined || ad.artifactManifest === expected));
      if (entry === undefined) throw noRelease(name, contractVersion);

      const { name: capability, ...origin } = structuredClone(entry.ad);
      if (entry.module !== undefined) return { module: entry.module as T, origin };
      const contracts: Record<string, number> = {};
      for (const { ad } of entries) {
        if (ad.providerId !== origin.providerId || ad.publisher !== origin.publisher ||
          ad.artifactManifest !== origin.artifactManifest) continue;
        contracts[ad.name] = ad.contractVersion;
      }
      const contractEntries = Object.entries(contracts).sort(([left], [right]) => left.localeCompare(right, "en"));
      const key = JSON.stringify([capability, contractVersion, origin.publisher, origin.artifactManifest, contractEntries]);
      let runtime = runtimes.get(key);
      if (!runtime) {
        runtime = createReleaseHost({ cache, pins, contracts });
        runtimes.set(key, runtime);
      }
      const { gate, host } = runtime;
      const release = await adoptProviderRelease(gate, membership, origin.providerId, origin.artifactManifest,
        { home, capability, contractVersion, signal });
      const verified = release.manifest.capabilities[capability];
      if (verified === undefined || verified.expose !== origin.expose || !isDeepStrictEqual(verified.task, entry.ad.task)) {
        throw new ReleaseRefused("missing-expose", { capability, message: `The sealed release does not map ${capability} to ${origin.expose}.` });
      }
      const module = await untilAbort(() => host.loadRemote<T>(`${release.name}/${verified.expose.slice(2)}`), signal);
      if (module === null || module === undefined) {
        throw new ReleaseRefused("missing-expose", { capability, message: `The verified expose ${verified.expose} returned no module.` });
      }
      signal.throwIfAborted();
      entry.module = module;
      return { module, origin };
    },
  };
}
