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
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

type RequestBody = string | Uint8Array | (() => Readable);
type RequestInput = Pick<RequestOptions, "method" | "headers" | "signal"> & { body?: RequestBody; idleMs?: number; localLinks?: readonly LinkInterface[] | undefined };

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

async function connectProvider(target: ProviderAddress, signal: AbortSignal, key?: IdentityKey, localLinks?: readonly LinkInterface[]) {
  signal.throwIfAborted();
  const local = localLinks ?? (target.links?.length ? hostLinks() : []);
  const { candidates: routes } = await selectTransports(local, target, { kind: "tcp" });
  let failure: unknown;
  for (const [index, route] of routes.entries()) {
    if (route.kind !== "tcp") continue;
    const timeout = AbortSignal.timeout(route.main && index === routes.length - 1 ? 4_000 : 200);
    try {
      const connection = await pinnedSocket(route.url, target.id, AbortSignal.any([signal, timeout]), key, route.local);
      return { ...connection, failed: () => invalidateTransportSelection(local, target, "tcp") };
    } catch (error) {
      invalidateTransportSelection(local, target, "tcp");
      signal.throwIfAborted();
      failure = error;
    }
  }
  throw failure;
}

export async function pinnedRequest(target: ProviderAddress, path: string, { idleMs, localLinks, ...options }: RequestInput = {}, key?: IdentityKey) {
  const signal = options.signal ?? AbortSignal.timeout(4_000);
  const { socket, host, port, failed } = await connectProvider(target, signal, key, localLinks);
  const abort = () => socket.destroy();
  signal.addEventListener("abort", abort, { once: true });
  socket.once("close", () => signal.removeEventListener("abort", abort));
  try {
    signal.throwIfAborted();
    if (idleMs !== undefined) socket.setTimeout(idleMs, () => socket.destroy());
    // Supply only the verified socket. The HTTP agent can never reconnect or follow redirects.
    const agent = new Agent();
    agent.createConnection = () => socket;
    const response = await httpRequest({ ...options, signal, host, port, path, agent });
    response.once("aborted", () => { if (!signal.aborted) failed(); });
    return response;
  } catch (error) {
    socket.destroy();
    if (signal.aborted) throw error;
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
    async request(path: string, options: Omit<RequestInput, "idleMs" | "localLinks">) {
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
