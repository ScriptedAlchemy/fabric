import type { IncomingMessage, ServerResponse } from "node:http";
import { TLSSocket } from "node:tls";
import { locationWithLinks, membershipBodyLimit, membershipLinksHeader, membershipWire } from "@fabric/contract/membership";
import type { GrantScope, ProviderAddress } from "@fabric/contract/membership";
import { tlsPeerId, readMembershipBody } from "@fabric/contract/membership-tls";
import { guestRootOfferHeader, rootRdmaHeader } from "@fabric/contract";
import type { Offer, ProviderCapabilities, ProviderId } from "@fabric/contract";
import type { JobMembership } from "./job-server.ts";
import { LocalMemberScopes, MemberStore, MembershipError } from "./membership-store.ts";

function bearer(request: IncomingMessage) {
  return /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "")?.[1] ?? "";
}

function identity(request: IncomingMessage) {
  const id = request.socket instanceof TLSSocket && tlsPeerId(request.socket);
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

function registeredLocation(url: string, request: IncomingMessage) {
  try { return locationWithLinks(url, request.headers[membershipLinksHeader]); }
  catch { throw new MembershipError(400, "Invalid provider links"); }
}

interface MembershipOptions {
  readonly id: ProviderId;
  readonly address: () => ProviderAddress;
  readonly capabilities: () => ProviderCapabilities;
  readonly offer: (withRoots: boolean, withRdma: boolean) => Offer;
  readonly hostSample?: () => Promise<ReturnType<typeof membershipWire.hostSample>>;
  readonly authority: MemberStore | undefined;
  readonly localScopes?: LocalMemberScopes;
  readonly verify: (token: string, scope: GrantScope) => ProviderId | Promise<ProviderId>;
}

export function computeMembership({ id, address, capabilities, offer, hostSample, authority, localScopes, verify }: MembershipOptions): JobMembership {
  return {
    async authorize(request, scope) {
      const token = bearer(request);
      if (scope !== "workspace-commands") return verify(token, scope);
      if (authority) {
        // The seed's own workspace grants are bound to the member's TLS key too, so a copied token is useless.
        if (!token) throw new MembershipError(401, "A grant is required");
        const peer = identity(request);
        const member = await verify(token, scope);
        if (member !== peer) throw new MembershipError(403, "Workspace access requires the member's TLS key");
        return member;
      }
      if (!token) throw new MembershipError(401, "A grant is required");
      const peer = identity(request);
      // A joined provider admits its own TLS key the way the seed does; other members need a local approval.
      if (peer !== id && !localScopes?.allows(peer, scope)) throw new MembershipError(403, "This provider has not approved the member for workspace commands");
      const member = await verify(token, "guest-jobs");
      if (member !== peer) throw new MembershipError(403, "Workspace access requires the member's TLS key");
      return member;
    },

    async route(request, response, path) {
      const method = request.method;
      let result: unknown;
      if (method === "GET" && path === "/v1/membership/view") {
        await verify(bearer(request), "discovery");
        result = { capabilities: capabilities(), offer: offer(request.headers[guestRootOfferHeader] === "1", request.headers[rootRdmaHeader] === "1") };
      } else if (method === "GET" && path === "/v1/membership/host" && hostSample) {
        await verify(bearer(request), "discovery");
        result = await hostSample();
      } else if (!authority || !path.startsWith("/v1/membership/")) {
        return false;
      } else if (method === "POST" && path === "/v1/membership/join") {
        const { code, fabricName, name, url } = await requestDocument(request, membershipWire.join);
        result = await authority.join(code, fabricName, { id: identity(request), name, ...registeredLocation(url, request) });
      } else if (method === "GET" && path === "/v1/membership/providers") {
        authority.authenticate(bearer(request));
        const withLinks = request.headers[membershipLinksHeader] === "1";
        const { id: seedId, url, links } = address();
        const self = { id: seedId, url, ...(withLinks && links?.length && { links }) };
        result = { fabricName: authority.fabricName, self, providers: authority.providers(withLinks) };
      } else if (method === "POST" && path === "/v1/membership/grants") {
        const { audience, scope } = await requestDocument(request, membershipWire.grantRequest);
        result = { token: authority.issue(bearer(request), audience, scope) };
      } else if (method === "POST" && path === "/v1/membership/register") {
        const url = await requestDocument(request, membershipWire.registration);
        result = { id: await authority.register(bearer(request), identity(request), registeredLocation(url, request)) };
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
