import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { Agent, request } from "node:http";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import { connect, TLSSocket } from "node:tls";
import type { ProviderId, TransferLink } from "@fabric/contract";
import type { ProviderAddress } from "@fabric/contract/membership";
import { socketTransferLink, tlsPeerId } from "@fabric/contract/membership-tls";
import type { IdentityKey } from "@fabric/contract/membership-tls";
import { invalidateTransportSelection, selectTransports } from "@fabric/contract/transports";
import type { LinkInterface, TransportCandidate } from "@fabric/contract/transports";
import type { PeerHeader } from "@fabric/contract/peer";
import { PeerFrames } from "./frames.ts";
import type { PeerReply } from "./frames.ts";

const route = "/v1/peer";
const protocol = "fabric-peer";
const token = () => randomBytes(16).toString("hex");
const isToken = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
const reject = (socket: Duplex, status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);

type Handler = (session: PeerSession, frame: PeerHeader, body: Buffer, signal: AbortSignal) => Promise<PeerReply>;

export interface PeerSession {
  readonly peer: ProviderId;
  readonly incarnation: string;
  readonly frames: PeerFrames;
  readonly link: TransferLink;
}

class SessionRefusal extends Error {}

async function upgrade(key: IdentityKey, peer: ProviderAddress, candidate: TransportCandidate, incarnation: string, signal: AbortSignal) {
  const url = new URL(candidate.url);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port || 443);
  const socket = connect({ ...key, host, port, ...(candidate.local && { localAddress: candidate.local }), ...(isIP(host) === 0 && { servername: host }),
    minVersion: "TLSv1.3", rejectUnauthorized: false });
  const abort = () => socket.destroy();
  signal.addEventListener("abort", abort, { once: true });
  try {
    await once(socket, "secureConnect", { signal });
    if (tlsPeerId(socket) !== peer.id) throw new SessionRefusal(`TLS identity at ${url.origin} does not match ${peer.id}`);
    const attempt = token();
    const remote = await new Promise<string>((resolve, reject) => {
      const agent = new Agent();
      agent.createConnection = () => socket;
      const outgoing = request({ agent, host, port, path: route, signal, headers: { connection: "Upgrade", upgrade: protocol,
        "fabric-incarnation": incarnation, "fabric-attempt": attempt } });
      outgoing.once("upgrade", (response, transport, head) => {
        const identity = response.headers["fabric-incarnation"];
        if (transport !== socket || response.headers.upgrade !== protocol || response.headers["fabric-attempt"] !== attempt || !isToken(identity)) {
          reject(new SessionRefusal("Invalid peer admission reply"));
          return;
        }
        if (head.length) socket.unshift(head);
        resolve(identity);
      });
      outgoing.once("error", reject);
      outgoing.once("response", response => {
        response.destroy();
        const message = `Peer admission returned HTTP ${response.statusCode}`;
        reject(response.statusCode === 503 ? new Error(message) : new SessionRefusal(message));
      });
      outgoing.end();
    });
    signal.throwIfAborted();
    return { remote, socket };
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Owns pinned sessions for one process. The declared addresses may change while a session drains. */
export class PeerSessions {
  readonly #incarnation = token();
  readonly #key: IdentityKey;
  readonly #links: readonly LinkInterface[];
  readonly #handle: Handler;
  readonly #admit: (peer: ProviderId, signal: AbortSignal) => Promise<boolean>;
  readonly #active = new Map<ProviderId, { declaration: string; opening: Promise<PeerSession> }>();
  readonly #inbound = new Map<string, PeerSession>();
  readonly #sessions = new Set<PeerSession>();
  readonly #lifetime = new AbortController();
  #pendingAdmissions = 0;

  constructor(options: { key: IdentityKey; localLinks: readonly LinkInterface[]; handle: Handler;
    admit: (peer: ProviderId, signal: AbortSignal) => Promise<boolean> }) {
    this.#key = options.key;
    this.#links = options.localLinks;
    this.#handle = options.handle;
    this.#admit = options.admit;
  }

  #attach(peer: ProviderId, incarnation: string, socket: TLSSocket, initiator: boolean) {
    const link = socketTransferLink(socket, "sender");
    const frames = new PeerFrames(socket, initiator, (frame, body, signal) => this.#handle(session, frame, body, signal));
    const session: PeerSession = { peer, incarnation, frames, link };
    this.#sessions.add(session);
    frames.signal.addEventListener("abort", () => this.#sessions.delete(session), { once: true });
    return session;
  }

  async #connect(peer: ProviderAddress) {
    const routes = await selectTransports(this.#links, peer, { kind: "tcp" });
    const lifetime = this.#lifetime.signal;
    let failure: unknown;
    for (const candidate of routes.candidates) {
      lifetime.throwIfAborted();
      try {
        const signal = AbortSignal.any([lifetime, AbortSignal.timeout(candidate.kind === "tcp" && candidate.main ? 4000 : 1000)]);
        const { socket, remote } = await upgrade(this.#key, peer, candidate, this.#incarnation, signal);
        return this.#attach(peer.id, remote, socket, true);
      } catch (error) {
        if (error instanceof SessionRefusal) throw error;
        failure = error;
        invalidateTransportSelection(this.#links, peer, "tcp");
      }
    }
    throw failure ?? new Error("No pinned peer route");
  }

  async connect(peer: ProviderAddress, signal: AbortSignal) {
    signal.throwIfAborted();
    this.#lifetime.signal.throwIfAborted();
    const declaration = JSON.stringify([peer.url, peer.links]);
    let current = this.#active.get(peer.id);
    if (current?.declaration !== declaration) {
      const opening = this.#connect(peer);
      current = { opening, declaration };
      const added = current;
      const forget = () => { if (this.#active.get(peer.id) === added) this.#active.delete(peer.id); };
      this.#active.set(peer.id, added);
      void opening.then(session => session.frames.signal.addEventListener("abort", forget, { once: true }), forget);
    }
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const session = await Promise.race([current.opening, cancelled.promise]);
      signal.throwIfAborted();
      session.frames.signal.throwIfAborted();
      return session;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  async accept(request: IncomingMessage, transport: Duplex, head: Buffer) {
    if (request.url !== route || request.method !== "GET" || request.headers.upgrade !== protocol || head.length ||
        !(transport instanceof TLSSocket) || transport.getProtocol() !== "TLSv1.3") {
      reject(transport, "400 Bad Request");
      return;
    }
    const peer = tlsPeerId(transport);
    const remote = request.headers["fabric-incarnation"];
    const attempt = request.headers["fabric-attempt"];
    if (!peer || !isToken(remote) || !isToken(attempt)) {
      reject(transport, "403 Forbidden");
      return;
    }
    if (this.#sessions.size + this.#pendingAdmissions >= 64 || this.#lifetime.signal.aborted) {
      reject(transport, "503 Service Unavailable");
      return;
    }
    const key = `${peer}:${remote}`;
    const abort = new AbortController();
    const gone = () => abort.abort();
    transport.on("error", gone);
    transport.once("close", gone);
    this.#pendingAdmissions++;
    try {
      const signal = AbortSignal.any([abort.signal, this.#lifetime.signal, AbortSignal.timeout(4000)]);
      if (!await this.#admit(peer, signal)) {
        reject(transport, "403 Forbidden");
        return;
      }
      signal.throwIfAborted();
      if (this.#inbound.has(key)) {
        reject(transport, "409 Conflict");
        return;
      }
      transport.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${protocol}\r\n` +
        `Fabric-Incarnation: ${this.#incarnation}\r\nFabric-Attempt: ${attempt}\r\n\r\n`);
      const session = this.#attach(peer, remote, transport, false);
      this.#inbound.set(key, session);
      session.frames.signal.addEventListener("abort", () => this.#inbound.delete(key), { once: true });
    } catch {
      if (!transport.destroyed) reject(transport, "503 Service Unavailable");
    } finally {
      this.#pendingAdmissions--;
      transport.removeListener("close", gone);
      if (this.#inbound.get(key)?.frames.signal.aborted === false) transport.removeListener("error", gone);
    }
  }

  close() {
    this.#lifetime.abort(new Error("Peer session manager closed"));
    for (const session of this.#sessions) session.frames.close();
  }
}
