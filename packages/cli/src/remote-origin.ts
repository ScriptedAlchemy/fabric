import { createPeerApplicationHost } from "@fabric/application/peer";
import type { ApplicationHost } from "@fabric/application";
import type { AdoptOptions, FabricRemoteGate } from "@fabric/client";
import { untilAbort } from "@fabric/client/abort";
import { verifiedManifest } from "@fabric/client/release/cache";
import type { ReleaseFileSource, ReleasePin } from "@fabric/client/release/cache";
import { peerRelease } from "@fabric/client/release/peer";
import { ReleaseRefused } from "@fabric/client/release/refusal";
import type { ProviderId } from "@fabric/contract";
import { declaredLinks } from "@fabric/contract/transports";
import { PeerSessions } from "@fabric/peer";
import { fabricHome, providerIdentity } from "@fabric/provider/provider-identity";
import { discoverMembership } from "./enrollment.ts";
import { machineStatus } from "./status.ts";
import { namedReadyProvider } from "./provider-names.ts";

/** Resolve a current enrolled provider by name or ID and adopt only a caller-pinned release. */
export async function adoptFrom(gate: FabricRemoteGate, from: string, digest: string,
  { home = fabricHome(), ...options }: AdoptOptions & { home?: string } = {}) {
  const { signal } = options;
  const membership = await untilAbort(() => discoverMembership(home), signal);
  const machine = namedProvider(membership, from);
  return adoptProviderRelease(gate, membership, machine.id, digest, { home, ...options });
}

type Membership = Awaited<ReturnType<typeof discoverMembership>>;

export function namedProvider({ registry }: Membership, from: string) {
  return machineStatus(namedReadyProvider(registry.list(), from));
}

async function outboundPeer({ registry, self }: Membership, provider: ProviderId, home: string, signal?: AbortSignal) {
  const target = registry.target(provider);
  if (!target) throw new Error("The provider left before the connection could open.");
  const key = await untilAbort(() => providerIdentity(home), signal);
  if (key.id !== self.id) throw new Error("Local provider identity changed.");
  signal?.throwIfAborted();
  const sessions = new PeerSessions({ key, localLinks: declaredLinks(self), admit: async () => false, async handle() { return { error: 1 }; } });
  return { sessions, target };
}

export async function connectApplicationHost(from: string, id: string,
  { home = fabricHome(), signal }: { home?: string; signal?: AbortSignal } = {}): Promise<ApplicationHost & AsyncDisposable> {
  const membership = await untilAbort(() => discoverMembership(home), signal);
  return (await connectProviderApplicationHost(membership, from, id, home, signal)).host;
}

export async function connectProviderApplicationHost(membership: Membership, from: string, id: string, home: string, signal?: AbortSignal) {
  const { id: providerId, name } = namedProvider(membership, from);
  const peer = await outboundPeer(membership, providerId, home, signal);
  try {
    const host = await createPeerApplicationHost({ ...peer, id, ...(signal && { signal }) });
    const dispose = async () => {
      try { await host.dispose(); }
      finally { peer.sessions.close(); }
    };
    const connected: ApplicationHost & AsyncDisposable = { ...host, dispose, [Symbol.asyncDispose]: dispose };
    return { provider: { id: providerId, name }, host: connected };
  } catch (error) {
    peer.sessions.close();
    throw error;
  }
}

export async function providerManifest(membership: Membership, provider: ProviderId, home: string, pin: ReleasePin, signal: AbortSignal) {
  return withProviderRelease(membership, provider, home, pin.artifactManifest, signal,
    async source => (await verifiedManifest(source, { pins: [pin], signal })).manifest);
}

export async function withProviderRelease<T>(membership: Membership, provider: ProviderId, home: string, digest: string,
  signal: AbortSignal | undefined, use: (source: ReleaseFileSource) => Promise<T>): Promise<T> {
  const { sessions, target } = await outboundPeer(membership, provider, home, signal);
  try {
    signal?.throwIfAborted();
    return await use(peerRelease(sessions, target, digest));
  } finally {
    sessions.close();
  }
}

export async function adoptProviderRelease(gate: FabricRemoteGate, membership: Membership,
  provider: ProviderId, digest: string, { home, ...options }: AdoptOptions & { home: string }) {
  return withProviderRelease(membership, provider, home, digest, options.signal, source => gate.adopt(source, options));
}

export interface LoadFromOptions extends AdoptOptions {
  readonly host: Parameters<NonNullable<FabricRemoteGate["apply"]>>[0];
  readonly gate: FabricRemoteGate;
  readonly digest: string;
  readonly home?: string;
}

/** Load an expose on the same Node host that verified the enrolled provider's release. */
export async function loadFrom<T = unknown>(from: string, expose: string,
  { host, gate, digest, ...options }: LoadFromOptions): Promise<T | null> {
  const { capability, signal } = options;
  signal?.throwIfAborted();
  if (!host.options.plugins.includes(gate)) throw new TypeError("Install the supplied fabricRemotes() gate on this host.");
  if (options.contractVersion !== undefined && !capability) throw new TypeError("Name the capability for this contract version.");
  const release = await adoptFrom(gate, from, digest, options);
  if (capability !== undefined && release.manifest.capabilities[capability]?.expose !== `./${expose}`) {
    throw new ReleaseRefused("missing-expose", { capability, message: `${capability} does not expose ./${expose} in this release.` });
  }
  return untilAbort(() => host.loadRemote<T>(`${release.name}/${expose}`), signal);
}
