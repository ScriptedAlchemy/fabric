// How a program on this machine submits with its running provider's enrollment. Kept apart from the provider's own
// server code, so a bundle that only submits work does not carry it.
import { isIPv4 } from "node:net";
import { membershipBodyLimit, membershipWire } from "@fabric/contract/membership";
import type { ProviderAddress } from "@fabric/contract/membership";
import { membershipReply } from "@fabric/contract/membership-tls";
import { declaredLinks, selectTransports } from "@fabric/contract/transports";
import type { TransportProbe } from "@fabric/contract/transports";
import { browseProviders } from "@fabric/client/discovery-announcement";
import { membershipClient } from "@fabric/client/discovery-enrollment";
import { ProviderRegistry } from "@fabric/client/discovery-registry";
import { EnrolledProviderPool } from "@fabric/client/provider-pool";
import { fabricHome, providerIdentity } from "@fabric/provider/provider-identity";
import { enrollmentRoutes } from "./fleet-config.ts";
import { requestControl } from "./control-socket.ts";

export async function locateSeed(seed: ProviderAddress, network: string, browse = browseProviders) {
  const peers = new Set([seed.url, ...(seed.links ?? []).map(link => link.url)]
    .map(url => new URL(url).hostname).filter(isIPv4));
  const replies = await Promise.allSettled([
    ...(peers.size ? [browse(undefined, peers)] : []),
    browse(network),
  ]);
  for (const reply of replies) {
    if (reply.status === "rejected") continue;
    const found = reply.value.find(candidate => candidate.id === seed.id && candidate.url !== seed.url);
    if (found) return { id: seed.id, url: found.url };
  }
  return seed;
}

export function localControl<T>(home: string, method: string, path: string, decode: (bytes: Uint8Array) => T, body?: unknown) {
  return requestControl(home, { method, path,
    signal: AbortSignal.timeout(4_000), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    .then(response => membershipReply(response, decode, membershipBodyLimit));
}

export async function runningMembership(home: string) {
  const { origin, enrollment, self } = await localControl(home, "GET", "/", membershipWire.local).catch(error => {
    if (["ENOENT", "ECONNREFUSED"].includes(error?.code)) throw new Error(`No running Fabric provider at ${home}. Start fabric up or fabric join.`, { cause: error });
    throw error;
  });
  const { links: local, route } = await enrollmentRoutes(home, declaredLinks(self));
  return { enrollment, self, local, client: membershipClient(enrollment, seed => locateSeed(seed, new URL(origin).hostname), undefined, local, route) };
}

export async function enrolledPool(home = fabricHome(), probe?: TransportProbe) {
  const { enrollment, self, local, client } = await runningMembership(home);
  const identity = await providerIdentity(home);
  if (identity.id !== enrollment.access.id) throw new Error("Local TLS identity does not match enrollment");
  return new EnrolledProviderPool(new ProviderRegistry({ client, localLinks: local,
    ...(probe && { onAddress: peer => { void selectTransports(local, peer, { kind: "rocev2", probe }); } }),
  }), client, identity, self, local);
}

export async function discoverMembership(home = fabricHome(), probe?: TransportProbe) {
  const { enrollment, self, local, client } = await runningMembership(home);
  const registry = new ProviderRegistry({ client, localLinks: local,
    ...(probe && { onAddress: peer => { void selectTransports(local, peer, { probe }); } }),
  });
  const start = performance.now();
  await registry.refresh();
  return { registry, client, enrollment, self, local, refreshMs: performance.now() - start };
}
