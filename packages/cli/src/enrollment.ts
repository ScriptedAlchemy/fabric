// How a program on this machine submits with its running provider's enrollment. Kept apart from the provider's own
// server code, so a bundle that only submits work does not carry it.
import { join } from "node:path";
import { membershipBodyLimit, membershipWire } from "@fabric/contract/membership";
import type { ProviderAddress } from "@fabric/contract/membership";
import { httpRequest, membershipReply } from "@fabric/contract/membership-tls";
import { declaredLinks, selectTransports } from "@fabric/contract/transports";
import type { TransportProbe } from "@fabric/contract/transports";
import { browseProviders } from "@fabric/client/discovery-announcement";
import { membershipClient } from "@fabric/client/discovery-enrollment";
import { ProviderRegistry } from "@fabric/client/discovery-registry";
import { EnrolledProviderPool } from "@fabric/client/provider-pool";
import { fabricHome, providerIdentity } from "@fabric/provider/provider-identity";

export function locator(network?: string) {
  return async (seed: ProviderAddress) => {
    const candidates = await browseProviders(network);
    return candidates.find(candidate => candidate.id === seed.id && candidate.url !== seed.url) ?? seed;
  };
}

export function localControl<T>(home: string, method: string, path: string, decode: (bytes: Uint8Array) => T, body?: unknown) {
  return httpRequest({ socketPath: join(home, "control.sock"), method, path,
    signal: AbortSignal.timeout(4_000), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    .then(response => membershipReply(response, decode, membershipBodyLimit));
}

export async function enrolledPool(home = fabricHome(), probe?: TransportProbe) {
  const { origin, enrollment, self } = await localControl(home, "GET", "/", membershipWire.local).catch(error => {
    if (["ENOENT", "ECONNREFUSED"].includes(error?.code)) throw new Error(`No running Fabric provider at ${home}. Start fabric up or fabric join.`, { cause: error });
    throw error;
  });
  const local = declaredLinks(self);
  const client = membershipClient(enrollment, locator(new URL(origin).hostname), undefined, local);
  const identity = await providerIdentity(home);
  if (identity.id !== enrollment.access.id) throw new Error("Local TLS identity does not match enrollment");
  return new EnrolledProviderPool(new ProviderRegistry({ client, localLinks: local,
    ...(probe && { onAddress: peer => { void selectTransports(local, peer, { kind: "rocev2", probe }); } }),
  }), client, identity, self);
}

export async function discoverMembership(home = fabricHome(), probe?: TransportProbe) {
  const { origin, enrollment, self } = await localControl(home, "GET", "/", membershipWire.local).catch(error => {
    if (["ENOENT", "ECONNREFUSED"].includes(error?.code)) throw new Error(`No running Fabric provider at ${home}. Start fabric up or fabric join.`, { cause: error });
    throw error;
  });
  const local = declaredLinks(self);
  const client = membershipClient(enrollment, locator(new URL(origin).hostname), undefined, local);
  const registry = new ProviderRegistry({ client, localLinks: local,
    ...(probe && { onAddress: peer => { void selectTransports(local, peer, { probe }); } }),
  });
  await registry.refresh();
  return { registry, client, enrollment, self };
}

