import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { Agent, request } from "node:http";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import { connect, TLSSocket } from "node:tls";
import { parseRdmaLink } from "@fabric/contract";
import type { ProviderId, TransferLink } from "@fabric/contract";
import type { ProviderAddress } from "@fabric/contract/membership";
import { socketTransferLink, tlsPeerId } from "@fabric/contract/membership-tls";
import type { IdentityKey } from "@fabric/contract/membership-tls";
import { invalidateTransportSelection, selectTransports, sharesIpv4Subnet } from "@fabric/contract/transports";
import type { LinkInterface, TransportCandidate, TransportProbe } from "@fabric/contract/transports";
import { peerOperation } from "@fabric/contract/peer";
import { errorMessage } from "@fabric/contract/wire";
import { cancellable, peerCommands } from "./commands.ts";
import { PeerFrames } from "./frames.ts";
import type { PeerCommandHeader, PeerReply } from "./frames.ts";
import { LaneMemory } from "./lane-memory.ts";
import type { LaneReservation, PeerMemoryPolicy } from "./lane-memory.ts";
import { LeaseAdmissions } from "./lease.ts";
import type { NativePeer, PeerCommandOperation, PeerEngine } from "./native.ts";

export type { PeerCommandHeader, PeerReply } from "./frames.ts";
export type { HostMemorySample, PeerMemoryPolicy } from "./lane-memory.ts";

const route = "/v1/peer";
const protocol = "fabric-peer";
const token = () => randomBytes(16).toString("hex");
const isToken = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
const reject = (socket: Duplex, status: string, headers = "") => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n${headers}\r\n`);

export type PeerHandler = (session: PeerSession, frame: PeerCommandHeader, body: Buffer, signal: AbortSignal) => Promise<PeerReply>;

export interface PeerSession {
  readonly peer: ProviderId;
  readonly incarnation: string;
  readonly admissions: LeaseAdmissions;
  readonly frames: PeerFrames;
  readonly link: TransferLink;
  readonly native?: PeerEngine;
  /** Why this session carries file frames on TLS although a RoCEv2 path to its peer was tried. */
  readonly fallback?: string;
  command(operation: PeerCommandOperation, stream: number, body: Buffer, signal: AbortSignal): Promise<Buffer>;
  filesystem(stream: number, command: Buffer, signal: AbortSignal, operation?: 17 | 20): Promise<Buffer>;
}

export function fileAttributesVersion(attributes: { dev?: unknown; ino?: unknown; size?: unknown; mtimeMs?: unknown; ctimeMs?: unknown }) {
  const { dev, ino, size, mtimeMs, ctimeMs } = attributes;
  return createHash("sha256").update(`${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`).digest().readUInt32LE(0) || 1;
}

class SessionRefusal extends Error {}

const refusalHeader = "fabric-lane-refusal";
// A refusal reason travels in a header, so it is one line of printable ASCII.
const headerText = (text: string) => text.replace(/[^\x20-\x7e]/g, " ").slice(0, 512);

/** The lane's bytes stay reserved until its engine closes. */
function holdLane(engine: PeerEngine, reservation: LaneReservation) {
  void engine.ready.then(() => reservation.registered(), () => {});
  void engine.closed.then(() => reservation.release(), () => reservation.release());
}

class JoinInboundSession extends Error {
  readonly incarnation: string;

  constructor(incarnation: string) {
    super("Peer won simultaneous session admission");
    this.incarnation = incarnation;
  }
}

function laneKey(socket: TLSSocket, initiator: string, acceptor: string, attempt: string, link: TransferLink) {
  return socket.exportKeyingMaterial(32, "EXPORTER-Fabric-Peer-Lanes",
    Buffer.from(JSON.stringify([initiator, acceptor, attempt, link.sender, link.receiver])));
}

async function upgrade(key: IdentityKey, peer: ProviderAddress, candidate: TransportCandidate, incarnation: string, signal: AbortSignal,
  provider: ProviderId | undefined, native?: { engine: NativePeer; reservation: LaneReservation }) {
  const url = new URL(candidate.url);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port || 443);
  const socket = connect({ ...key, host, port, ...(candidate.local && { localAddress: candidate.local }), ...(isIP(host) === 0 && { servername: host }),
    minVersion: "TLSv1.3", rejectUnauthorized: false });
  const abort = () => socket.destroy();
  signal.addEventListener("abort", abort, { once: true });
  let started = false;
  try {
    await once(socket, "secureConnect", { signal });
    if (tlsPeerId(socket) !== peer.id) throw new SessionRefusal(`TLS identity at ${url.origin} does not match ${peer.id}`);
    const attempt = token();
    const rdma = candidate.kind === "rocev2";
    const { remote, lanePort } = await new Promise<{ remote: string; lanePort?: number }>((resolve, reject) => {
      const agent = new Agent();
      agent.createConnection = () => socket;
      const outgoing = request({ agent, host, port, path: route, signal, headers: { connection: "Upgrade", upgrade: protocol,
        "fabric-incarnation": incarnation, "fabric-attempt": attempt,
        ...(provider && { "fabric-bidirectional": "1" }),
        ...(rdma && { "fabric-lane": JSON.stringify({ sender: candidate.local, receiver: candidate.remote }) }) } });
      outgoing.once("upgrade", (response, transport, head) => {
        const identity = response.headers["fabric-incarnation"];
        const port = Number(response.headers["fabric-lane-port"]);
        if (transport !== socket || response.headers.upgrade !== protocol || response.headers["fabric-attempt"] !== attempt || !isToken(identity)) {
          reject(new SessionRefusal("Invalid peer admission reply"));
          return;
        }
        if (rdma && (!Number.isInteger(port) || port < 1 || port > 65535)) {
          reject(new SessionRefusal("Invalid admitted RoCEv2 port"));
          return;
        }
        if (head.length) socket.unshift(head);
        resolve({ remote: identity, ...(rdma && { lanePort: port }) });
      });
      outgoing.once("error", reject);
      outgoing.once("response", response => {
        response.destroy();
        const refusal = response.headers[refusalHeader];
        const message = typeof refusal === "string" && rdma ? `The peer refused the RoCEv2 lane: ${headerText(refusal)}`
          : `Peer admission returned HTTP ${response.statusCode}`;
        const winner = response.headers["fabric-winning-incarnation"];
        if (response.statusCode === 409 && provider && peer.id < provider && isToken(winner)) {
          reject(new JoinInboundSession(winner));
        } else reject(response.statusCode === 503 ? new Error(message) : new SessionRefusal(message));
      });
      outgoing.end();
    });
    signal.throwIfAborted();
    if (candidate.kind === "rocev2" && native && lanePort) {
      const link = socketTransferLink(socket, "sender");
      if (link.sender !== candidate.local || link.receiver !== candidate.remote) throw new SessionRefusal("RoCEv2 admission used different endpoints");
      const lane = native.engine.start(link.sender, link.receiver, lanePort, laneKey(socket, incarnation, remote, attempt, link),
        native.reservation.bytes);
      started = true;
      holdLane(lane, native.reservation);
      socket.once("close", () => lane.stop());
      try {
        await lane.ready;
        signal.throwIfAborted();
        return { remote, socket, lane };
      } catch (error) {
        lane.stop();
        await lane.closed;
        if (typeof error === "object" && error !== null && "errno" in error && error.errno === 13) {
          throw new SessionRefusal("RoCEv2 lane authentication failed");
        }
        throw error;
      }
    }
    return { remote, socket };
  } catch (error) {
    if (!started) native?.reservation.release();
    socket.destroy();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

type Dial = { opening: Promise<PeerSession>; inbound: PromiseWithResolvers<PeerSession>; session?: PeerSession };

/** Owns pinned sessions for one process. */
export class PeerSessions {
  readonly #incarnation = token();
  readonly #key: IdentityKey;
  #links: readonly LinkInterface[];
  readonly #handle: PeerHandler;
  readonly #native: NativePeer | undefined;
  readonly #laneMemory: LaneMemory | undefined;
  readonly #probe: TransportProbe | undefined;
  readonly #admit: (peer: ProviderId, signal: AbortSignal) => Promise<boolean>;
  readonly #active = new Map<ProviderId, Dial>();
  readonly #inbound = new Map<string, PeerSession>();
  readonly #inboundProviders = new Map<ProviderId, PeerSession>();
  readonly #provider: ProviderId | undefined;
  readonly #sessions = new Set<PeerSession>();
  readonly #lifetime = new AbortController();
  readonly #keepaliveMs: number | undefined;
  #pendingAdmissions = 0;
  #retired = false;

  constructor(options: { key: IdentityKey; localLinks: readonly LinkInterface[]; handle: PeerHandler;
    admit: (peer: ProviderId, signal: AbortSignal) => Promise<boolean>;
    /** A native engine opens RoCEv2 lanes only within the provider's memory policy. */
    native?: { engine: NativePeer; memory: PeerMemoryPolicy }; probe?: TransportProbe;
    provider?: ProviderId; keepaliveMs?: number }) {
    this.#key = options.key;
    this.#links = options.localLinks;
    this.#handle = options.handle;
    this.#admit = options.admit;
    this.#native = options.native?.engine;
    this.#laneMemory = options.native && new LaneMemory(options.native.memory);
    this.#probe = options.probe;
    this.#provider = options.provider;
    this.#keepaliveMs = options.keepaliveMs;
  }

  updateLocalLinks(links: readonly LinkInterface[]) {
    this.#links = links;
  }

  #attach(peer: ProviderId, incarnation: string, socket: TLSSocket, initiator: boolean, native?: PeerEngine, fallback?: string): PeerSession {
    const link = socketTransferLink(socket, "sender");
    // Without this a frame waits for the ACK of the reply before it, which the other side delays by about 40 ms.
    socket.setNoDelay();
    let ready = !native;
    let idleTimer: NodeJS.Timeout | undefined;
    const idleChanged = () => {
      if (!frames.idle) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      } else if (ready && !idleTimer && !frames.signal.aborted) {
        idleTimer = setTimeout(() => {
          idleTimer = undefined;
          const stats = native?.stats();
          if (frames.idle && !stats?.descriptors && !stats?.busySlots) frames.close();
          else idleChanged();
        }, 30_000).unref();
      }
    };
    const frames = new PeerFrames(socket, initiator, (frame, body, signal) => {
      if (native && (frame.operation === peerOperation.filesystem || frame.operation === peerOperation.path || frame.operation === peerOperation.application)) {
        return Promise.reject(new Error("Peer command arrived outside the small lane"));
      }
      return this.#handle(session, frame, body, signal);
    }, idleChanged, this.#keepaliveMs);
    const commands = peerCommands(frames, native, (frame, body, signal) => this.#handle(session, frame, body, signal));
    const session: PeerSession = { peer, incarnation, frames, link, ...commands, admissions: new LeaseAdmissions(),
      ...(native ? { native } : fallback !== undefined && { fallback }) };
    this.#sessions.add(session);
    frames.signal.addEventListener("abort", () => {
      clearTimeout(idleTimer);
      this.#sessions.delete(session);
    }, { once: true });
    if (native) {
      frames.signal.addEventListener("abort", () => native.stop(), { once: true });
      void native.closed.then(() => frames.close(new Error("The peer RoCEv2 lane closed")));
      void native.ready.then(() => { ready = true; idleChanged(); }, () => {});
    }
    idleChanged();
    return session;
  }

  async #connect(peer: ProviderAddress, inbound: Promise<PeerSession>, links = this.#links) {
    const routes = await selectTransports(links, peer, { ...(!this.#native && { kind: "tcp" }),
      ...(this.#probe && { probe: this.#probe }) });
    const lifetime = this.#lifetime.signal;
    let failure: unknown;
    let fallback: string | undefined;
    for (const candidate of routes.candidates) {
      lifetime.throwIfAborted();
      let native: { engine: NativePeer; reservation: LaneReservation } | undefined;
      if (candidate.kind === "rocev2" && this.#native && this.#laneMemory) {
        const reservation = this.#laneMemory.admit(this.#native.laneBytes);
        if (typeof reservation === "string") {
          fallback ??= `${candidate.local} to ${candidate.remote}: this host refused the RoCEv2 lane: ${reservation}`;
          continue;
        }
        native = { engine: this.#native, reservation };
      }
      try {
        const signal = AbortSignal.any([lifetime, AbortSignal.timeout(candidate.kind === "tcp" && candidate.main ? 4000 : 1000)]);
        const { socket, remote, lane } = await upgrade(this.#key, peer, candidate, this.#incarnation, signal,
          this.#retired || this.#provider === peer.id ? undefined : this.#provider, native);
        return this.#attach(peer.id, remote, socket, true, lane, fallback);
      } catch (error) {
        if (error instanceof JoinInboundSession) {
          const winning = await cancellable(inbound, AbortSignal.any([lifetime, AbortSignal.timeout(4000)]));
          if (winning.incarnation !== error.incarnation) throw new SessionRefusal("Simultaneous admission changed the peer incarnation");
          return winning;
        }
        if (error instanceof SessionRefusal) throw error;
        failure = error;
        if (candidate.kind === "rocev2") fallback ??= `${candidate.local} to ${candidate.remote}: ${errorMessage(error)}`;
        invalidateTransportSelection(links, peer, candidate.kind);
      }
    }
    throw failure ?? new Error("No pinned peer route");
  }

  async connect(peer: ProviderAddress, signal: AbortSignal) {
    signal.throwIfAborted();
    this.#lifetime.signal.throwIfAborted();
    const accepted = this.#inboundProviders.get(peer.id);
    if (accepted && !accepted.frames.signal.aborted && !accepted.frames.retiring) {
      if (accepted.native) await cancellable(accepted.native.ready, signal);
      signal.throwIfAborted();
      accepted.frames.signal.throwIfAborted();
      return accepted;
    }
    let current = this.#active.get(peer.id);
    if (!current || current.session?.frames.retiring) {
      const inbound = Promise.withResolvers<PeerSession>();
      const opening = this.#connect(peer, inbound.promise);
      current = { opening, inbound };
      const added = current;
      const forget = () => { if (this.#active.get(peer.id) === added) this.#active.delete(peer.id); };
      this.#active.set(peer.id, added);
      void opening.then(session => {
        added.session = session;
        if (session.frames.signal.aborted) forget();
        else session.frames.signal.addEventListener("abort", forget, { once: true });
      }, forget);
    }
    const session = await cancellable(current.opening, signal);
    signal.throwIfAborted();
    session.frames.signal.throwIfAborted();
    return session;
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
    const provider = this.#provider;
    const shared = provider !== undefined && peer !== provider && request.headers["fabric-bidirectional"] === "1";
    const proposed = request.headers["fabric-lane"];
    let native: PeerEngine | undefined;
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
      const dial = this.#active.get(peer);
      if (shared && provider < peer && dial && (!dial.session || dial.session.incarnation === remote)) {
        reject(transport, "409 Conflict", `Fabric-Winning-Incarnation: ${this.#incarnation}\r\n`);
        return;
      }
      if (this.#inbound.has(key)) {
        reject(transport, "409 Conflict");
        return;
      }
      if (proposed !== undefined) {
        if (typeof proposed !== "string") {
          reject(transport, "400 Bad Request");
          return;
        }
        const parsed = parseRdmaLink(proposed);
        const route = socketTransferLink(transport, "receiver");
        if (!parsed.ok || parsed.value.sender !== route.sender || parsed.value.receiver !== route.receiver) {
          reject(transport, "403 Forbidden");
          return;
        }
        if (!this.#native || !this.#laneMemory ||
            !this.#links.some(link => link.roce && link.address === route.receiver && sharesIpv4Subnet(link, route.sender))) {
          reject(transport, "503 Service Unavailable", `Fabric-Lane-Refusal: ${route.receiver} has no RoCEv2 engine on a link shared with ${route.sender}\r\n`);
          return;
        }
        const reservation = this.#laneMemory.admit(this.#native.laneBytes);
        if (typeof reservation === "string") {
          reject(transport, "503 Service Unavailable", `Fabric-Lane-Refusal: ${headerText(reservation)}\r\n`);
          return;
        }
        try {
          native = this.#native.start(route.receiver, route.sender, 0, laneKey(transport, remote, this.#incarnation, attempt, route), reservation.bytes);
        } catch (error) {
          reservation.release();
          throw error;
        }
        holdLane(native, reservation);
        void native.ready.catch(() => transport.destroy());
      }
      transport.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${protocol}\r\n` +
        `Fabric-Incarnation: ${this.#incarnation}\r\nFabric-Attempt: ${attempt}\r\n` +
        (native ? `Fabric-Lane-Port: ${native.port}\r\n` : "") + "\r\n");
      const session = this.#attach(peer, remote, transport, false, native);
      this.#inbound.set(key, session);
      session.frames.signal.addEventListener("abort", () => this.#inbound.delete(key), { once: true });
      if (shared) {
        this.#inboundProviders.set(peer, session);
        session.frames.signal.addEventListener("abort", () => {
          if (this.#inboundProviders.get(peer) === session) this.#inboundProviders.delete(peer);
        }, { once: true });
        if (dial) {
          if (native) void native.ready.then(() => dial.inbound.resolve(session), () => {});
          else dial.inbound.resolve(session);
        }
      }
    } catch {
      native?.stop();
      if (!transport.destroyed) reject(transport, "503 Service Unavailable");
    } finally {
      this.#pendingAdmissions--;
      transport.removeListener("close", gone);
      if (this.#inbound.get(key)?.frames.signal.aborted === false) transport.removeListener("error", gone);
    }
  }

  /**
   * Tells every peer that another process of this provider takes its new work. A session this process still opens for its
   * remaining jobs is one-way, so a peer never picks it to reach the provider.
   */
  retire() {
    this.#retired = true;
    for (const session of this.#sessions) session.frames.announceRetirement();
  }

  /** The replacement failed, so this process is the provider's again. */
  resume() { this.#retired = false; }

  close() {
    this.#lifetime.abort(new Error("Peer session manager closed"));
    for (const session of this.#sessions) session.frames.close();
  }

  stats() {
    return [...this.#sessions].map(session => ({ peer: session.peer, incarnation: session.incarnation, idle: session.frames.idle,
      transport: session.native ? "rocev2" : "tls", ...(session.fallback && { fallback: session.fallback }),
      javascript: session.admissions.stats(), native: session.native?.stats() }));
  }
}
