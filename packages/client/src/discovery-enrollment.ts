import { membershipBodyLimit, membershipWire } from "@fabric/contract/membership";
import type { Enrollment, GrantScope, Invite, ProviderAddress } from "@fabric/contract/membership";
import { MembershipHttpError, membershipReply, pinnedRequest } from "@fabric/contract/membership-tls";
import type { IdentityKey } from "@fabric/contract/membership-tls";
import type { ProviderId } from "@fabric/contract";

function call<T>(seed: ProviderAddress, path: string, decode: (data: Uint8Array) => T, {
  credential, body, key, signal,
}: { credential?: string; body?: unknown; key?: IdentityKey; signal?: AbortSignal | undefined } = {}) {
  const headers = {
    ...(credential && { authorization: `Bearer ${credential}` }),
    ...(body !== undefined && { "content-type": "application/json" }),
  };
  const options = body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) };
  return pinnedRequest(seed, `/v1/membership/${path}`, { ...options, signal: signal && AbortSignal.any([signal, AbortSignal.timeout(4_000)]) }, key)
    .then(response => membershipReply(response, decode, membershipBodyLimit));
}

export function membershipClient(enrollment: Enrollment, locate: (seed: ProviderAddress) => Promise<ProviderAddress>, key?: IdentityKey) {
  let seed = enrollment.seed;
  const credential = enrollment.access.credential;
  async function send<T>(path: string, decode: (data: Uint8Array) => T, body?: unknown, signal?: AbortSignal) {
    // Retries only change the address. The TLS pin remains the enrollment's.
    try { return await call(seed, path, decode, { credential, body, signal, ...(key && { key }) }); }
    catch (error) {
      signal?.throwIfAborted();
      if (error instanceof MembershipHttpError) throw error;
      const next = await locate(seed);
      signal?.throwIfAborted();
      if (next.id !== seed.id || next.url === seed.url) throw error;
      const result = await call(next, path, decode, { credential, body, signal, ...(key && { key }) });
      seed = next;
      return result;
    }
  }

  return {
    async providers() {
      const snapshot = await send("providers", membershipWire.snapshot);
      if (snapshot.fabricName !== enrollment.fabricName || snapshot.self.id !== seed.id) throw new Error("Fabric authority returned a different identity or fabric");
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
    register(url: string) {
      return send("register", membershipWire.principal, { url });
    },
  };
}

export async function redeemInvite(invite: Invite, seed: ProviderAddress, self: ProviderAddress, name: string, key: IdentityKey): Promise<Enrollment> {
  if (seed.id !== invite.seed.id) throw new Error("The invite requires a different authority TLS identity");
  const access = await call(seed, "join", membershipWire.access, {
    key, body: { fabricName: invite.fabricName, code: invite.code, name, url: self.url },
  });
  if (access.id !== self.id) throw new Error("The authority enrolled a different TLS identity");
  return { fabricName: invite.fabricName, seed, access };
}
