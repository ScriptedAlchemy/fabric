import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { Agent, request } from "node:http";
import type { IncomingMessage, RequestOptions } from "node:http";
import { isIP } from "node:net";
import type { Socket } from "node:net";
import type { TransferLink } from "./transfer.ts";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { connect } from "node:tls";
import type { TLSSocket } from "node:tls";
import { errorMessage } from "./wire.ts";
import { hostLinks, invalidateTransportSelection, selectTransports } from "./transports.ts";
import type { LinkInterface } from "./transports.ts";
import { membershipOrigin, membershipProviderId } from "./membership.ts";
import type { ProviderAddress } from "./membership.ts";

export interface IdentityKey { readonly key: string; readonly cert: string }

export function certificateIdentity(bytes: Buffer | string) {
  const certificate = new X509Certificate(bytes);
  const spki = certificate.publicKey.export({ type: "spki", format: "der" });
  return membershipProviderId(`SHA256:${createHash("sha256").update(spki).digest("hex")}`);
}

export function tlsPeerId(socket: TLSSocket) {
  const certificate = socket.getPeerCertificate();
  return certificate.raw ? certificateIdentity(certificate.raw) : undefined;
}

export function socketTransferLink(socket: Socket, side: "sender" | "receiver"): TransferLink {
  const mappedIpv4 = /^::ffff:(?=\d+\.)/i;
  const local = socket.localAddress?.replace(mappedIpv4, "");
  const peer = socket.remoteAddress?.replace(mappedIpv4, "");
  if (!local || !peer) throw new Error("The connection has no IP endpoints");
  return side === "sender" ? { sender: local, receiver: peer } : { sender: peer, receiver: local };
}

export class MembershipHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Fabric membership request returned HTTP ${status}`);
    this.status = status;
  }
}

export class PinnedRequestDispatched extends Error {
  constructor(cause: unknown) {
    super(errorMessage(cause), { cause });
  }
}

type RequestBody = string | Uint8Array | (() => Readable);
type RequestInput = Pick<RequestOptions, "method" | "headers" | "signal"> & { body?: RequestBody; localLinks?: readonly LinkInterface[] | undefined };

async function pinnedSocket(origin: string, id: ProviderAddress["id"], signal: AbortSignal, key?: IdentityKey, localAddress?: string) {
  signal.throwIfAborted();
  const url = new URL(membershipOrigin(origin));
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port || 443);
  const socket = connect({ ...key, host, port, ...(localAddress && { localAddress }), ...(isIP(host) === 0 && { servername: host }),
    minVersion: "TLSv1.3", rejectUnauthorized: false });
  try {
    await once(socket, "secureConnect", { signal });
    if (tlsPeerId(socket) !== id) throw new Error(`TLS identity at ${url.origin} does not match ${id}`);
    return { socket, host, port };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

/** How long a route has to itself before the next one is tried beside it. */
const routeHeadStartMs = 200;

/**
 * Tries the routes in the selector's order and keeps the first that proves the provider's identity. The next route
 * starts once the last one fails or has had its head start, and a started route is never dropped for being slow:
 * a dead link costs one head start, and a slow route still wins when nothing faster answers.
 */
async function connectProvider(target: ProviderAddress, signal: AbortSignal, key?: IdentityKey, localLinks?: readonly LinkInterface[]) {
  signal.throwIfAborted();
  const local = localLinks ?? (target.links?.length ? hostLinks() : []);
  const { candidates } = await selectTransports(local, target, { kind: "tcp" });
  const routes = candidates.filter(route => route.kind === "tcp");
  const failed = () => invalidateTransportSelection(local, target, "tcp");
  const done = new AbortController();
  const connected = Promise.withResolvers<Awaited<ReturnType<typeof pinnedSocket>>>();
  let started = 0;
  let open = 0;
  let failure: unknown;
  let headStart: NodeJS.Timeout | undefined;
  const next = () => {
    clearTimeout(headStart);
    const route = routes[started];
    if (!route) return;
    started++;
    open++;
    if (started < routes.length) headStart = setTimeout(next, routeHeadStartMs);
    pinnedSocket(route.url, target.id, AbortSignal.any([signal, done.signal, AbortSignal.timeout(4_000)]), key, route.local).then(connection => {
      if (done.signal.aborted) connection.socket.destroy();
      else {
        done.abort();
        connected.resolve(connection);
      }
    }, (error: unknown) => {
      open--;
      if (done.signal.aborted) return;
      failed();
      if (signal.aborted) return connected.reject(signal.reason);
      // The main address is the one every caller knows, so its failure explains the most.
      if (route.main || failure === undefined) failure = error;
      if (started < routes.length) next();
      else if (open === 0) connected.reject(failure);
    });
  };
  next();
  try {
    return { ...await connected.promise, failed };
  } finally {
    clearTimeout(headStart);
    done.abort();
  }
}

export async function pinnedRequest(target: ProviderAddress, path: string, { localLinks, ...options }: RequestInput = {}, key?: IdentityKey) {
  const signal = options.signal ?? AbortSignal.timeout(4_000);
  const { socket, host, port, failed } = await connectProvider(target, signal, key, localLinks);
  const abort = () => socket.destroy();
  signal.addEventListener("abort", abort, { once: true });
  socket.once("close", () => signal.removeEventListener("abort", abort));
  try {
    signal.throwIfAborted();
    // Supply only the verified socket. The HTTP agent can never reconnect or follow redirects.
    const agent = new Agent();
    agent.createConnection = () => socket;
    const response = await httpRequest({ ...options, signal, host, port, path, agent });
    response.once("aborted", () => { if (!signal.aborted) failed(); });
    return response;
  } catch (error) {
    socket.destroy();
    if (signal.aborted) throw new PinnedRequestDispatched(signal.reason);
    failed();
    throw new PinnedRequestDispatched(error);
  }
}

/** An HTTP keep-alive connection that can only use its original, verified TLS socket. */
export async function openPinnedConnection(target: ProviderAddress, signal: AbortSignal, key: IdentityKey, localLinks?: readonly LinkInterface[]) {
  const { socket, host, port, failed } = await connectProvider(target, signal, key, localLinks);
  const agent = new Agent({ keepAlive: true, maxSockets: 1, timeout: 45_000 });
  let attached = false;
  agent.createConnection = (_options, callback) => {
    if (attached || socket.destroyed) {
      callback?.(new Error("The pinned HTTP connection closed"), socket);
      return;
    }
    attached = true;
    return socket;
  };
  return {
    link: socketTransferLink(socket, "sender"),
    get closed() { return socket.destroyed || socket.readableEnded || socket.writableEnded; },
    async request(path: string, options: Omit<RequestInput, "localLinks">) {
      options.signal?.throwIfAborted();
      try {
        const response = await httpRequest({ ...options, host, port, path, agent });
        response.once("aborted", () => { if (!options.signal?.aborted) failed(); });
        return response;
      } catch (error) {
        if (options.signal?.aborted) throw error;
        failed();
        throw new PinnedRequestDispatched(error);
      }
    },
    close() {
      agent.destroy();
      socket.destroy();
    },
  };
}

export function httpRequest({ body, ...options }: RequestOptions & { body?: RequestBody }): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const outgoing = request(options, resolve);
    outgoing.once("error", reject);
    // Without a listener, Node drops the connection of an answer 101 and the request never settles, not even when aborted.
    outgoing.once("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new Error("The server switched protocols, which nobody asked for"));
    });
    if (typeof body !== "function") {
      outgoing.end(body);
      return;
    }
    // A streaming request supplies Expect: 100-continue. Until the server admits it,
    // it can return a cache hit or a refusal without opening the source file.
    outgoing.once("continue", () => {
      try { void pipeline(body(), outgoing).catch(reject); }
      catch (error) { outgoing.destroy(); reject(error); }
    });
    outgoing.flushHeaders();
  });
}

export async function readMembershipBody(message: IncomingMessage, maxBytes: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of message) {
    if (!Buffer.isBuffer(chunk)) throw new TypeError("Expected binary HTTP data");
    size += chunk.length;
    if (size > maxBytes) throw new TypeError("Membership document exceeds the size limit");
    chunks.push(chunk);
  }
  return chunks[0] && chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
}

export async function membershipReply<T>(response: IncomingMessage, decode: (data: Uint8Array) => T, maxBytes: number) {
  if (response.statusCode === undefined || response.statusCode < 200 || response.statusCode >= 300) {
    response.destroy();
    throw new MembershipHttpError(response.statusCode ?? 500);
  }
  return decode(await readMembershipBody(response, maxBytes));
}
