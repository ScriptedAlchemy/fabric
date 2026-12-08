import { membershipBodyLimit, membershipLinksHeader, membershipWire } from "@fabric/contract/membership";
import type { Enrollment, GrantScope, Invite, ProviderAddress } from "@fabric/contract/membership";
import { MembershipHttpError, membershipReply, openPinnedConnection, pinnedRequest, PinnedRequestDispatched, readMembershipBody } from "@fabric/contract/membership-tls";
import type { IdentityKey } from "@fabric/contract/membership-tls";
import { declaredLinks } from "@fabric/contract/transports";
import type { LinkInterface } from "@fabric/contract/transports";
import type { ProviderId } from "@fabric/contract";

function call<T>(seed: ProviderAddress, path: string, decode: (data: Uint8Array) => T, {
  credential, body, key, signal, links, localLinks,
}: { credential?: string; body?: unknown; key?: IdentityKey; signal?: AbortSignal | undefined; links?: string | undefined; localLinks?: readonly LinkInterface[] | undefined } = {},
request = pinnedRequest) {
  const headers = {
    ...(credential && { authorization: `Bearer ${credential}` }),
    ...(body !== undefined && { "content-type": "application/json" }),
    ...(links !== undefined && { [membershipLinksHeader]: links }),
  };
  const options = body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) };
  return request(seed, `/v1/membership/${path}`, { ...options, localLinks, signal: signal && AbortSignal.any([signal, AbortSignal.timeout(4_000)]) }, key)
    .then(async response => {
      try { return await membershipReply(response, decode, membershipBodyLimit); }
      catch (error) {
        if (error instanceof MembershipHttpError) throw error;
        throw new PinnedRequestDispatched(error);
      }
    });
}

export function membershipClient(enrollment: Enrollment, locate: (seed: ProviderAddress) => Promise<ProviderAddress>, key?: IdentityKey, localLinks?: readonly LinkInterface[]) {
  let seed = enrollment.seed;
  const credential = enrollment.access.credential;
  type CheckConnection = Awaited<ReturnType<typeof openPinnedConnection>>;
  let checks: { target: ProviderAddress; opening: Promise<CheckConnection>; connection?: CheckConnection } | undefined;
  const checkRequest: typeof pinnedRequest = async (target, path, options) => {
    if (!key) return pinnedRequest(target, path, options);
    if (!checks || checks.target !== target || checks.connection?.closed) {
      if (checks?.connection?.closed) checks.connection.close();
      const opening = openPinnedConnection(target, AbortSignal.timeout(4_000), key, localLinks);
      const current: NonNullable<typeof checks> = { target, opening };
      checks = current;
      void opening.then(connection => { current.connection = connection; }, () => {
        if (checks === current) checks = undefined;
      });
    }
    const current = checks;
    const connection = await current.opening;
    try {
      const response = await connection.request(path, { ...options, signal: options?.signal ?? AbortSignal.timeout(4_000) });
      const status = response.statusCode ?? 500;
      if (status < 200 || status >= 300) {
        await readMembershipBody(response, membershipBodyLimit);
        throw new MembershipHttpError(status);
      }
      return response;
    } catch (error) {
      if (connection.closed && checks === current) checks = undefined;
      throw error;
    }
  };

  async function send<T>(path: string, decode: (data: Uint8Array) => T, body?: unknown, signal?: AbortSignal, links?: string) {
    // Retries only change the address. The TLS pin remains the enrollment's.
    const options = { credential, body, signal, links, localLinks, ...(key && { key }) };
    const request = path === "check" ? checkRequest : pinnedRequest;
    try { return await call(seed, path, decode, options, request); }
    catch (error) {
      signal?.throwIfAborted();
      if (error instanceof MembershipHttpError || error instanceof PinnedRequestDispatched) throw error;
      const next = await locate(seed);
      signal?.throwIfAborted();
      if (next.id !== seed.id || next.url === seed.url) throw error;
      const result = await call(next, path, decode, options, request);
      seed = next;
      return result;
    }
  }

  return {
    seedAddress() { return seed; },
    async providers() {
      const snapshot = await send("providers", membershipWire.snapshot);
      if (snapshot.fabricName !== enrollment.fabricName || snapshot.self.id !== seed.id) throw new Error("Fabric authority returned a different identity or fabric");
      if (seed.url !== snapshot.self.url || JSON.stringify(seed.links) !== JSON.stringify(snapshot.self.links)) seed = snapshot.self;
      return [seed, ...snapshot.providers];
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
    key, localLinks: self.links && declaredLinks(self), body: { fabricName: invite.fabricName, code: invite.code, name, url: self.url }, links: self.links && JSON.stringify(self.links),
  });
  if (access.id !== self.id) throw new Error("The authority enrolled a different TLS identity");
  return { fabricName: invite.fabricName, seed, access };
}
