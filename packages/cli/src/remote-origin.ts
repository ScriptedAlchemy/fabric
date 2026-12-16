import type { AdoptOptions, FabricRemoteGate } from "@fabric/client";
import { untilAbort } from "@fabric/client/abort";
import { peerRelease } from "@fabric/client/release/peer";
import { ReleaseRefused } from "@fabric/client/release/refusal";
import type { ProviderId } from "@fabric/contract";
import { declaredLinks } from "@fabric/contract/transports";
import { PeerSessions } from "@fabric/peer";
import { fabricHome, providerIdentity } from "@fabric/provider/provider-identity";
import { discoverMembership } from "./enrollment.ts";
import { machineStatus } from "./status.ts";

/** Resolve a current enrolled provider by name or ID and adopt only a caller-pinned release. */
export async function adoptFrom(gate: FabricRemoteGate, from: string, digest: string,
  { home = fabricHome(), ...options }: AdoptOptions & { home?: string } = {}) {
  const { signal } = options;
  const membership = await untilAbort(() => discoverMembership(home), signal);
  const machine = releaseProvider(membership, from);
  return adoptProviderRelease(gate, membership, machine.id, digest, { home, ...options });
}

type Membership = Awaited<ReturnType<typeof discoverMembership>>;

export function releaseProvider({ registry }: Membership, from: string) {
  const matches = registry.list().map(machineStatus).filter(machine => machine.name === from || machine.id === from);
  const machine = matches[0];
  if (!machine) throw new Error(`No ready provider named ${JSON.stringify(from)}. Check fabric status or use the provider ID.`);
  if (matches.length > 1) throw new Error(`Multiple providers match ${JSON.stringify(from)}. Use a provider ID from fabric status --json.`);
  if (machine.state !== "ready") throw new Error(`Provider ${machine.id} is unreachable. ${machine.why} ${machine.fix ?? "Check fabric status."}`);
  return machine;
}

export async function adoptProviderRelease(gate: FabricRemoteGate, { registry, self }: Membership,
  provider: ProviderId, digest: string, { home, ...options }: AdoptOptions & { home: string }) {
  const { signal } = options;
  const target = registry.target(provider);
  if (!target) throw new Error("The provider left before the release could be read.");
  const key = await untilAbort(() => providerIdentity(home), signal);
  if (key.id !== self.id) throw new Error("Local provider identity changed.");
  const sessions = new PeerSessions({ key, localLinks: declaredLinks(self), admit: async () => false, async handle() { return { error: 1 }; } });
  try {
    signal?.throwIfAborted();
    return await gate.adopt(peerRelease(sessions, target, digest), options);
  } finally {
    sessions.close();
  }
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
