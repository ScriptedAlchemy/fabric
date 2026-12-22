import type { IncomingMessage, ServerResponse } from "node:http";
import { TLSSocket } from "node:tls";
import { hostMemoryHeader, membershipBodyLimit, membershipWire } from "@fabric/contract/membership";
import type { GrantScope, ProviderAddress } from "@fabric/contract/membership";
import { tlsPeerId, readMembershipBody } from "@fabric/contract/membership-tls";
import type { Offer, ProviderCapabilities, ProviderId } from "@fabric/contract";
import type { JobMembership } from "./job-server.ts";
import { LocalMemberScopes, MemberStore, MembershipError } from "./membership-store.ts";

function bearer(request: IncomingMessage) {
  return /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "")?.[1] ?? "";
}

function peer(request: IncomingMessage) {
  return request.socket instanceof TLSSocket ? tlsPeerId(request.socket) : undefined;
}

function identity(request: IncomingMessage) {
  const id = peer(request);
  if (!id) throw new MembershipError(401, "A member TLS certificate is required");
  return id;
}

export async function requestDocument<T>(request: IncomingMessage, decode: (bytes: Uint8Array) => T) {
  try { return decode(await readMembershipBody(request, membershipBodyLimit)); }
  catch { throw new MembershipError(400, "Invalid membership document"); }
}

export function membershipResponse(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

export interface ActivityAccess {
  readonly viewers: ReadonlySet<ProviderId>;
  readonly read: () => Promise<unknown>;
}

interface MembershipOptions {
  readonly id: ProviderId;
  readonly address: () => ProviderAddress;
  readonly capabilities: () => ProviderCapabilities;
  readonly offer: () => Offer;
  readonly admissionRefusal?: () => string | undefined;
  readonly hostSample?: () => Promise<ReturnType<typeof membershipWire.hostSample>>;
  readonly authority: MemberStore | undefined;
  readonly localScopes?: LocalMemberScopes;
  readonly activity?: ActivityAccess;
  readonly verify: (token: string, scope: GrantScope) => ProviderId | Promise<ProviderId>;
}

export function computeMembership({ id, address, capabilities, offer, admissionRefusal, hostSample, authority, localScopes, activity, verify }: MembershipOptions): JobMembership {
  return {
    ...(admissionRefusal && { admissionRefusal }),
    async authorize(peer, token, scope) {
      if (scope !== "workspace-commands") return verify(token, scope);
      if (!token) throw new MembershipError(401, "A grant is required");
      if (!peer) throw new MembershipError(401, "A member TLS certificate is required");
      // A workspace grant is bound to the member's TLS key, so a copied token is useless.
      // A joined provider admits its own TLS key the way the seed does; other members need a local approval.
      if (!authority && peer !== id && !localScopes?.allows(peer, scope)) {
        throw new MembershipError(403, "This provider has not approved the member for workspace commands");
      }
      const member = await verify(token, authority ? scope : "guest-jobs");
      if (member !== peer) throw new MembershipError(403, "Workspace access requires the member's TLS key");
      return member;
    },

    async route(request, response, path) {
      const method = request.method;
      const viewer = method === "GET" && path === "/v1/membership/activity" ? peer(request) : undefined;
      let result: unknown;
      if (method === "GET" && path === "/v1/membership/view") {
        await verify(bearer(request), "discovery");
        const why = admissionRefusal?.();
        const { hostAvailableMiB, ...offered } = offer();
        if (hostAvailableMiB !== undefined) response.setHeader(hostMemoryHeader, hostAvailableMiB);
        if (why) {
          const { backends, unavailable, nativeAdmissionRefusal, nativeNetworkRefusal, ...provider } = capabilities();
          result = {
            capabilities: { ...provider, backends: [], unavailable: [...unavailable, ...backends.map(({ kind }) => ({ kind, why }))] },
            offer: { ...offered, freeCores: 0, freeSlots: 0 },
          };
        } else result = { capabilities: capabilities(), offer: offered };
      } else if (method === "GET" && path === "/v1/membership/host" && hostSample) {
        await verify(bearer(request), "discovery");
        result = await hostSample();
      } else if (viewer && activity?.viewers.has(viewer)) {
        const token = bearer(request);
        if (!token) throw new MembershipError(401, "A grant is required");
        if (await verify(token, "guest-jobs") !== viewer) throw new MembershipError(403, "Activity requires the viewer's TLS key");
        try { result = await activity.read(); }
        catch { throw new MembershipError(503, "Activity is unavailable"); }
      } else if (!authority || !path.startsWith("/v1/membership/")) {
        return false;
      } else if (method === "POST" && path === "/v1/membership/join") {
        const { code, fabricName, name, ...location } = await requestDocument(request, membershipWire.join);
        result = await authority.join(code, fabricName, { id: identity(request), name, ...location });
      } else if (method === "GET" && path === "/v1/membership/providers") {
        authority.authenticate(bearer(request));
        result = { fabricName: authority.fabricName, self: { ...address(), name: capabilities().name }, providers: authority.providers() };
      } else if (method === "POST" && path === "/v1/membership/grants") {
        const { audience, scope } = await requestDocument(request, membershipWire.grantRequest);
        result = { token: authority.issue(bearer(request), audience, scope) };
      } else if (method === "POST" && path === "/v1/membership/register") {
        const location = await requestDocument(request, membershipWire.registration);
        result = { id: await authority.register(bearer(request), identity(request), location) };
      } else if (method === "POST" && path === "/v1/membership/check") {
        const audience = authority.authenticate(bearer(request)).id;
        if (audience === id || audience !== identity(request)) throw new MembershipError(403, "Grant checks require the audience's TLS key");
        const { token, scope } = await requestDocument(request, membershipWire.grantCheck);
        result = { id: authority.verify(token, audience, scope) };
      } else {
        return false;
      }
      membershipResponse(response, 200, result);
      return true;
    },
  };
}
