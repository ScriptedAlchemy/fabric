import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { Agent, request } from "node:http";
import type { IncomingMessage, RequestOptions } from "node:http";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { connect } from "node:tls";
import type { TLSSocket } from "node:tls";
import { sharedProviderLinks } from "./membership-links.ts";
import { membershipOrigin, membershipProviderId } from "./membership.ts";
import type { ProviderAddress } from "./membership.ts";

export { interfaceSpeedMbps } from "./membership-links.ts";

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

export class MembershipHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Fabric membership request returned HTTP ${status}`);
    this.status = status;
  }
}

type RequestBody = string | Uint8Array | (() => Readable);
type RequestInput = Pick<RequestOptions, "method" | "headers" | "signal"> & { body?: RequestBody; idleMs?: number };

async function pinnedSocket(origin: string, id: ProviderAddress["id"], signal: AbortSignal, key?: IdentityKey) {
  signal.throwIfAborted();
  const url = new URL(membershipOrigin(origin));
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port || 443);
  const socket = connect({ ...key, host, port, ...(isIP(host) === 0 && { servername: host }),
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

const routeCache = new WeakMap<ProviderAddress, { urls: readonly string[]; retryAt: Map<string, number> }>();

async function connectProvider(target: ProviderAddress, signal: AbortSignal, key?: IdentityKey) {
  if (target.links?.length) {
    let routes = routeCache.get(target);
    if (!routes) {
      routes = { urls: sharedProviderLinks(target), retryAt: new Map() };
      routeCache.set(target, routes);
    }
    for (const url of routes.urls) {
      if ((routes.retryAt.get(url) ?? 0) > performance.now()) continue;
      try { return await pinnedSocket(url, target.id, AbortSignal.any([signal, AbortSignal.timeout(200)]), key); }
      catch {
        signal.throwIfAborted();
        routes.retryAt.set(url, performance.now() + 2_000);
      }
    }
  }
  return pinnedSocket(target.url, target.id, AbortSignal.any([signal, AbortSignal.timeout(4_000)]), key);
}

export async function pinnedRequest(target: ProviderAddress, path: string, { idleMs, ...options }: RequestInput = {}, key?: IdentityKey) {
  const signal = options.signal ?? AbortSignal.timeout(4_000);
  const { socket, host, port } = await connectProvider(target, signal, key);
  const abort = () => socket.destroy();
  signal.addEventListener("abort", abort, { once: true });
  socket.once("close", () => signal.removeEventListener("abort", abort));
  try {
    signal.throwIfAborted();
    if (idleMs !== undefined) socket.setTimeout(idleMs, () => socket.destroy());
    // Supply only the verified socket. The HTTP agent can never reconnect or follow redirects.
    const agent = new Agent();
    agent.createConnection = () => socket;
    return await httpRequest({ ...options, signal, host, port, path, agent });
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

/** An HTTP keep-alive connection that can only use its original, verified TLS socket. */
export async function openPinnedConnection(target: ProviderAddress, signal: AbortSignal, key: IdentityKey) {
  const { socket, host, port } = await connectProvider(target, signal, key);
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
    get addresses() {
      return { local: socket.localAddress, peer: socket.remoteAddress };
    },
    get closed() { return socket.destroyed || socket.readableEnded || socket.writableEnded; },
    request(path: string, options: Omit<RequestInput, "idleMs">) {
      options.signal?.throwIfAborted();
      return httpRequest({ ...options, host, port, path, agent });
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
