import { membershipBodyLimit, membershipLinksHeader, membershipWire } from "@fabric/contract/membership";
import type { Enrollment, GrantScope, Invite, ProviderAddress } from "@fabric/contract/membership";
import { MembershipHttpError, membershipReply, pinnedRequest } from "@fabric/contract/membership-tls";
import type { IdentityKey } from "@fabric/contract/membership-tls";
import type { ProviderId } from "@fabric/contract";

function call<T>(seed: ProviderAddress, path: string, decode: (data: Uint8Array) => T, {
  credential, body, key, signal, links,
}: { credential?: string; body?: unknown; key?: IdentityKey; signal?: AbortSignal | undefined; links?: string | undefined } = {}) {
  const headers = {
    ...(credential && { authorization: `Bearer ${credential}` }),
    ...(body !== undefined && { "content-type": "application/json" }),
    ...(links !== undefined && { [membershipLinksHeader]: links }),
  };
  const options = body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) };
  return pinnedRequest(seed, `/v1/membership/${path}`, { ...options, signal: signal && AbortSignal.any([signal, AbortSignal.timeout(4_000)]) }, key)
    .then(response => membershipReply(response, decode, membershipBodyLimit));
}

export function membershipClient(enrollment: Enrollment, locate: (seed: ProviderAddress) => Promise<ProviderAddress>, key?: IdentityKey) {
  let seed = enrollment.seed;
  const credential = enrollment.access.credential;
  async function send<T>(path: string, decode: (data: Uint8Array) => T, body?: unknown, signal?: AbortSignal, links?: string) {
    // Retries only change the address. The TLS pin remains the enrollment's.
    const options = { credential, body, signal, links, ...(key && { key }) };
    try { return await call(seed, path, decode, options); }
    catch (error) {
      signal?.throwIfAborted();
      if (error instanceof MembershipHttpError) throw error;
      const next = await locate(seed);
      signal?.throwIfAborted();
      if (next.id !== seed.id || next.url === seed.url) throw error;
      const result = await call(next, path, decode, options);
      seed = next;
      return result;
    }
  }

  return {
    seedAddress() { return seed; },
    async providers(withLinks = true) {
      const snapshot = await send("providers", membershipWire.snapshot, undefined, undefined, withLinks ? "1" : undefined);
      if (snapshot.fabricName !== enrollment.fabricName || snapshot.self.id !== seed.id) throw new Error("Fabric authority returned a different identity or fabric");
      if (withLinks) seed = snapshot.self;
      return [snapshot.self, ...snapshot.providers];
    },
    grant(audience: ProviderId, scope: GrantScope, signal?: AbortSignal) {
      // A joined destination uses the guest grant as enrollment proof and authorizes workspace access itself.
      const seedScope = audience !== seed.id && scope === "workspace-commands" ? "guest-jobs" : scope;
      return send("grants", membershipWire.grant, { audience, scope: seedScope }, signal);
    },
    check(token: string, scope: GrantScope) {
      return send("check", membershipWire.principal, { token, scope });
    },
    register(url: string, links?: ProviderAddress["links"]) {
      return send("register", membershipWire.principal, { url }, undefined, links && JSON.stringify(links));
    },
  };
}

export async function redeemInvite(invite: Invite, seed: ProviderAddress, self: ProviderAddress, name: string, key: IdentityKey): Promise<Enrollment> {
  if (seed.id !== invite.seed.id) throw new Error("The invite requires a different authority TLS identity");
  const access = await call(seed, "join", membershipWire.access, {
    key, body: { fabricName: invite.fabricName, code: invite.code, name, url: self.url }, links: self.links && JSON.stringify(self.links),
  });
  if (access.id !== self.id) throw new Error("The authority enrolled a different TLS identity");
  return { fabricName: invite.fabricName, seed, access };
}
