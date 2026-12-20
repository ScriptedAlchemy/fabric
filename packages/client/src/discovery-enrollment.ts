import { membershipBodyLimit, membershipWire } from "@fabric/contract/membership";
import type { EnrolledProvider, Enrollment, GrantScope, Invite, ProviderAddress } from "@fabric/contract/membership";
import { MembershipHttpError, membershipReply, openPinnedConnection, pinnedRequest, PinnedRequestDispatched, readMembershipBody } from "@fabric/contract/membership-tls";
import type { IdentityKey } from "@fabric/contract/membership-tls";
import { declaredLinks } from "@fabric/contract/transports";
import type { LinkInterface } from "@fabric/contract/transports";
import type { ProviderId } from "@fabric/contract";

function call<T>(seed: ProviderAddress, path: string, decode: (data: Uint8Array) => T, {
  credential, body, key, signal, localLinks,
}: { credential?: string; body?: unknown; key?: IdentityKey; signal?: AbortSignal | undefined; localLinks?: readonly LinkInterface[] | undefined } = {},
request = pinnedRequest) {
  const headers = {
    ...(credential && { authorization: `Bearer ${credential}` }),
    ...(body !== undefined && { "content-type": "application/json" }),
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

export function membershipClient(enrollment: Enrollment, locate: (seed: ProviderAddress) => Promise<ProviderAddress>, key?: IdentityKey, localLinks?: readonly LinkInterface[],
  route: <T extends ProviderAddress>(address: T) => T = address => address) {
  let seed = route(enrollment.seed);
  const searches = new WeakMap<ProviderAddress, Promise<ProviderAddress>>();
  const credential = enrollment.access.credential;
  type SeedConnection = Awaited<ReturnType<typeof openPinnedConnection>>;
  let reads: { target: ProviderAddress; opening: Promise<SeedConnection>; connection?: SeedConnection } | undefined;
  const readRequest: typeof pinnedRequest = async (target, path, options) => {
    if (!key) return pinnedRequest(target, path, options);
    if (!reads || reads.target.url !== target.url || reads.connection?.closed) {
      if (reads?.connection?.closed) reads.connection.close();
      const opening = openPinnedConnection(target, AbortSignal.timeout(4_000), key, localLinks);
      const current: NonNullable<typeof reads> = { target, opening };
      reads = current;
      void opening.then(connection => { current.connection = connection; }, () => {
        if (reads === current) reads = undefined;
      });
    }
    const current = reads;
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
      if (connection.closed && reads === current) reads = undefined;
      throw error;
    }
  };

  async function rediscover(target: ProviderAddress) {
    if (target.url !== seed.url) return seed;
    // A lookup depends on the failed address and its links. Another request may already have moved the seed.
    let search = searches.get(target);
    if (!search) {
      search = locate(target).finally(() => searches.delete(target));
      searches.set(target, search);
    }
    return route(await search);
  }

  async function send<T>(path: string, decode: (data: Uint8Array) => T, body?: unknown, signal?: AbortSignal) {
    // Retries only change the address. The TLS pin remains the enrollment's.
    const options = { credential, body, signal, localLinks, ...(key && { key }) };
    // Keep the pin and socket, but read current membership on every request.
    const request = path === "check" || path === "providers" ? readRequest : pinnedRequest;
    const target = seed;
    try { return await call(target, path, decode, options, request); }
    catch (error) {
      signal?.throwIfAborted();
      if (error instanceof MembershipHttpError || error instanceof PinnedRequestDispatched) throw error;
      const next = await rediscover(target);
      signal?.throwIfAborted();
      if (next.id !== target.id || next.url === target.url) throw error;
      const result = await call(next, path, decode, options, request);
      // A providers reply supplies the full address, including links, after identity validation.
      if (path !== "providers" && seed === target) seed = next;
      return result;
    }
  }

  return {
    seedAddress() { return seed; },
    updateRoutes(routes: { links: readonly LinkInterface[]; route: typeof route }) {
      localLinks = routes.links;
      route = routes.route;
    },
    /** Every enrolled provider, the seed first, each with the name it enrolled under. */
    async providers(signal?: AbortSignal): Promise<EnrolledProvider[]> {
      const target = seed;
      const snapshot = await send("providers", membershipWire.snapshot, undefined, signal);
      if (snapshot.fabricName !== enrollment.fabricName || snapshot.self.id !== seed.id) throw new Error("Fabric authority returned a different identity or fabric");
      const { name, ...current } = route(snapshot.self);
      if (seed === target && (seed.url !== current.url || JSON.stringify(seed.links) !== JSON.stringify(current.links))) seed = current;
      return [{ ...seed, name }, ...snapshot.providers.map(route)];
    },
    grant(audience: ProviderId, scope: GrantScope, signal?: AbortSignal) {
      // A joined destination uses the guest grant as enrollment proof and authorizes workspace access itself.
      const seedScope = audience !== seed.id && scope === "workspace-commands" ? "guest-jobs" : scope;
      return send("grants", membershipWire.grant, { audience, scope: seedScope }, signal);
    },
    check(token: string, scope: GrantScope) {
      return send("check", membershipWire.principal, { token, scope });
    },
    register(url: string, links?: ProviderAddress["links"], signal?: AbortSignal) {
      return send("register", membershipWire.principal, { url, ...(links && { links }) }, signal);
    },
  };
}

export async function redeemInvite(invite: Invite, seed: ProviderAddress, self: ProviderAddress, name: string, key: IdentityKey): Promise<Enrollment> {
  if (seed.id !== invite.seed.id) throw new Error("The invite requires a different authority TLS identity");
  const access = await call(seed, "join", membershipWire.access, {
    key, localLinks: self.links && declaredLinks(self), body: { fabricName: invite.fabricName, code: invite.code, name, url: self.url, ...(self.links && { links: self.links }) },
  });
  if (access.id !== self.id) throw new Error("The authority enrolled a different TLS identity");
  return { fabricName: invite.fabricName, seed, access };
}
