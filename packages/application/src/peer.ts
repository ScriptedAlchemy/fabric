import type { ProviderId } from "@fabric/contract";
import {
  parseApplicationHostDescription, parseApplicationHostRequestJson, parseApplicationHostResponseJson,
} from "@fabric/contract/application";
import type { ApplicationHostRequest } from "@fabric/contract/application";
import type { ProviderAddress } from "@fabric/contract/membership";
import { peerOperation, peerSmallBytes } from "@fabric/contract/peer";
import type { PeerHandler, PeerSession, PeerSessions } from "@fabric/peer";
import { MembershipLeases } from "@fabric/peer/lease";
import type { MembershipLease } from "@fabric/peer/lease";
import {
  DEFAULT_REQUEST_TIMEOUT_MS, dispatchApplicationRequest, errorResponse, messageText, parsed,
  remoteApplicationHost, responseValue,
} from "./transport.ts";
import type { ApplicationHost } from "./types.ts";
import { ApplicationCreateNotSent, createBeforeDispatch } from "./errors.ts";

export interface PeerApplicationContext {
  readonly self: ProviderAddress;
  readonly sessions: PeerSessions;
  readonly providers: (signal?: AbortSignal) => Promise<readonly ProviderAddress[]>;
  readonly signal: AbortSignal;
}

export type StartPeerApplication = (context: PeerApplicationContext) => {
  readonly host: ApplicationHost;
  readonly allow: ReadonlySet<ProviderId>;
} | Promise<{ readonly host: ApplicationHost; readonly allow: ReadonlySet<ProviderId> }>;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export async function createPeerApplicationHost(options: {
  sessions: PeerSessions;
  target: ProviderAddress;
  id: string;
  signal?: AbortSignal;
}): Promise<ApplicationHost> {
  const { sessions, target } = options;
  const lifetime = new AbortController();
  const opening = AbortSignal.any([options.signal ?? lifetime.signal, AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS)]);
  const attached = await sessions.connect(target, opening);
  const incarnation = attached.incarnation;

  async function exchange(message: ApplicationHostRequest, outer?: AbortSignal) {
    const managed = message.operation === "create" && message.request.creation !== undefined;
    const body = createBeforeDispatch(managed, () => Buffer.from(messageText(message, peerSmallBytes)));
    const signal = AbortSignal.any([lifetime.signal, outer ?? lifetime.signal, AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS)]);
    const session = await sessions.connect(target, signal).catch(error => {
      throw managed ? new ApplicationCreateNotSent(error) : error;
    });
    createBeforeDispatch(managed, () => {
      signal.throwIfAborted();
      if (session.incarnation !== incarnation) {
        throw new Error("Application peer restarted. Attach to the new host explicitly.");
      }
    });
    const reply = await session.command(peerOperation.application, session.frames.newStream(), body, signal);
    return responseValue(parsed(parseApplicationHostResponseJson(utf8.decode(reply))), message.id);
  }

  const description = parsed(parseApplicationHostDescription(await exchange({ schema: 1, id: "describe", operation: "describe" }, opening)));
  if (description.id !== options.id) throw new Error("Application host identity does not match the configured id");
  return remoteApplicationHost(description, "peer", exchange, () => lifetime.abort(new Error("Application peer connection closed")));
}

/** Every allowed member has access to this host. Use separate hosts for separate authorities. */
export function servePeerApplicationHost(options: {
  host: ApplicationHost;
  allow: ReadonlySet<ProviderId>;
  liveMembers: (signal: AbortSignal) => ReadonlySet<ProviderId> | Promise<ReadonlySet<ProviderId>>;
}): PeerHandler {
  const leases = new MembershipLeases(options.liveMembers);
  const binding = new WeakMap<PeerSession, Promise<MembershipLease>>();

  async function membership(session: PeerSession, signal: AbortSignal) {
    let current = binding.get(session);
    if (current === undefined) {
      current = leases.bind(session.peer, Number.MAX_SAFE_INTEGER, session.frames.signal, () => {});
      binding.set(session, current);
      void current.then(lease => {
        const forget = () => { if (binding.get(session) === current) binding.delete(session); };
        if (lease.signal.aborted) forget();
        else lease.signal.addEventListener("abort", forget, { once: true });
      }, () => { if (binding.get(session) === current) binding.delete(session); });
    }
    const lease = await current;
    signal.throwIfAborted();
    lease.admit(session.admissions);
  }

  return async (session, frame, body, signal) => {
    let id = "invalid";
    try {
      if (frame.operation !== peerOperation.application || frame.handle || frame.offset !== 0n ||
          frame.requested !== peerSmallBytes || body.length > peerSmallBytes) throw new TypeError("Invalid application frame");
      const request = parsed(parseApplicationHostRequestJson(utf8.decode(body)));
      id = request.id;
      if (!options.allow.has(session.peer)) throw new Error("This peer is not approved for the application host");
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS)]);
      await membership(session, deadline);
      const reply = await dispatchApplicationRequest(options.host, request, deadline);
      deadline.throwIfAborted();
      return { body: Buffer.from(messageText(reply, peerSmallBytes)) };
    } catch (error) {
      return { body: Buffer.from(messageText(errorResponse(id, error), peerSmallBytes)) };
    }
  };
}
