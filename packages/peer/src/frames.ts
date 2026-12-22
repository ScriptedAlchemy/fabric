import type { Duplex } from "node:stream";
import { decodePeerHeader, encodePeerHeader, peerBulkBytes, peerHeaderBytes, peerOperation } from "@fabric/contract/peer";
import type { PeerHeader, PeerOperation } from "@fabric/contract/peer";

const credit = 32;
const streamCredit = 8;
/** A session in use that has heard nothing for this long is pinged; after three intervals it closes. */
export const peerKeepaliveMs = 15_000;
const empty = Buffer.alloc(0);
const tag = Buffer.alloc(16);

/** An echo with this handle also says that its sender takes no new work. An older peer only answers the echo. */
const retiringHandle = 1;

export interface PeerCall {
  readonly operation: PeerOperation;
  readonly stream: number;
  readonly handle?: number;
  readonly offset?: bigint;
  readonly requested?: number;
  readonly body?: Uint8Array;
}

export type PeerReply = { readonly body?: Uint8Array; readonly error?: number };
export type PeerCommandHeader = Pick<PeerHeader, "stream" | "operation" | "handle" | "offset" | "requested">;
type Pending = { frame: PeerHeader; reply: PromiseWithResolvers<Buffer> };
type Handler = (frame: PeerHeader, body: Buffer, signal: AbortSignal) => Promise<PeerReply>;

export class PeerDispatchError extends Error {
  constructor(cause: unknown) {
    super("Peer exchange was dispatched", { cause });
  }
}

export class PeerReplyError extends Error {
  readonly errno: number;

  constructor(errno: number) {
    super(`Peer operation failed with errno ${errno}`);
    this.errno = errno;
  }
}

/** One ordered frame stream on an authenticated TLS socket. */
export class PeerFrames {
  readonly #socket: Duplex;
  readonly #handler: Handler;
  readonly #activity: () => void;
  readonly #lifetime = new AbortController();
  readonly signal: AbortSignal = this.#lifetime.signal;
  readonly #pending = new Map<bigint, Pending>();
  readonly #incoming = new Map<number, { count: number; lifetime: AbortController }>();
  readonly #outgoing = new Map<number, number>();
  readonly #idle = new Set<PromiseWithResolvers<void>>();
  /** These replies still settle credit, but nobody is waiting on them to keep the session in use. */
  readonly #unreferenced = new Set<bigint>();
  readonly #keepalive: NodeJS.Timeout;
  #heard = performance.now();
  #pinging = false;
  #sent = 0n;
  #received = 0n;
  #activeFrames = 0;
  #retained = 0;
  #nextStream: number;
  readonly #localHigh: boolean;
  #header: PeerHeader | undefined;
  #retiring = false;

  constructor(socket: Duplex, initiator: boolean, handler: Handler, activity = () => {}, keepaliveMs = peerKeepaliveMs) {
    this.#socket = socket;
    this.#handler = handler;
    // An idle session does not keep its process running.
    const hold = (held: boolean) => {
      const handle: unknown = Reflect.get(socket, held ? "ref" : "unref");
      if (typeof handle === "function") handle.call(socket);
    };
    this.#activity = () => {
      hold(!this.idle);
      activity();
    };
    this.#localHigh = !initiator;
    this.#nextStream = initiator ? 1 : 0x80000001;
    socket.on("readable", () => this.#read());
    socket.on("error", error => this.close(error));
    socket.once("end", () => this.close(new Error("Peer ended the frame stream")));
    socket.once("close", () => this.close(new Error("Peer closed the frame stream")));
    hold(false);
    let ping: number | undefined;
    this.#keepalive = setInterval(() => {
      if (this.idle) return;
      const silent = performance.now() - this.#heard;
      if (silent >= 3 * keepaliveMs) this.close(new Error(`Peer sent nothing for ${Math.round(silent / 1000)} s`));
      else if (silent >= keepaliveMs && !this.#pinging) {
        this.#pinging = true;
        ping ??= this.newStream();
        void this.exchange({ operation: peerOperation.echo, stream: ping }, this.signal)
          .catch(() => {}).finally(() => { this.#pinging = false; });
      }
    }, keepaliveMs / 3).unref();
  }

  get idle() { return this.#retained === 0 && this.#pending.size === this.#unreferenced.size && this.#activeFrames === 0; }

  /** The peer's process is being replaced: calls on this session still finish, and new work belongs on a new one. */
  get retiring() { return this.#retiring; }

  announceRetirement() {
    if (this.signal.aborted) return;
    void this.exchange({ operation: peerOperation.echo, stream: this.newStream(), handle: retiringHandle }, this.signal, { unref: true })
      .catch(() => {});
  }

  retain() {
    this.signal.throwIfAborted();
    this.#retained++;
    this.#activity();
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.#retained--;
      this.#activity();
    };
  }

  newStream() {
    this.signal.throwIfAborted();
    if ((this.#nextStream >= 0x80000000) !== this.#localHigh || this.#nextStream >= 0xffffffff) {
      throw new Error("Peer exhausted its stream IDs");
    }
    return this.#nextStream++;
  }

  #write(frame: PeerHeader, body: Uint8Array) {
    const header = encodePeerHeader(frame);
    if (this.#socket.destroyed) throw new Error("Peer frame socket closed");
    if (this.#socket.writableLength + body.byteLength + peerHeaderBytes > (credit * 2 + 1) * (peerBulkBytes + peerHeaderBytes)) {
      throw new Error("Peer exhausted TLS send capacity");
    }
    this.#socket.cork();
    this.#socket.write(header);
    if (body.byteLength) this.#socket.write(body);
    this.#socket.uncork();
  }

  async #waitForCredit(signal: AbortSignal) {
    const waiting = Promise.withResolvers<void>();
    const abort = () => waiting.reject(signal.reason);
    signal.throwIfAborted();
    signal.addEventListener("abort", abort, { once: true });
    this.#idle.add(waiting);
    try {
      await waiting.promise;
    } finally {
      signal.removeEventListener("abort", abort);
      this.#idle.delete(waiting);
    }
  }

  async exchange(call: PeerCall, signal: AbortSignal, { unref = false, reserveControl = false } = {}) {
    signal.throwIfAborted();
    const lifetime = AbortSignal.any([this.signal, signal]);
    if (!call.stream || ((call.stream >= 0x80000000) !== this.#localHigh) || call.operation === peerOperation.reset) {
      throw new TypeError("Invalid local peer stream operation");
    }
    const reserve = reserveControl ? 1 : 0;
    while (this.#pending.size >= credit - reserve || (this.#outgoing.get(call.stream) ?? 0) >= streamCredit - reserve) {
      await this.#waitForCredit(lifetime);
    }
    lifetime.throwIfAborted();
    const body = call.body ?? empty;
    const sequence = ++this.#sent;
    const frame: PeerHeader = { sequence, request: sequence, direction: 0, operation: call.operation, stream: call.stream,
      handle: call.handle ?? 0, offset: call.offset ?? 0n, requested: call.requested ?? 0, length: body.byteLength,
      error: 0, serviceNs: 0n, readNs: 0n, verifyNs: 0n, tag };
    const reply = Promise.withResolvers<Buffer>();
    this.#pending.set(sequence, { frame, reply });
    if (unref) this.#unreferenced.add(sequence);
    this.#activity();
    this.#outgoing.set(call.stream, (this.#outgoing.get(call.stream) ?? 0) + 1);
    const abort = () => {
      if (!this.#pending.has(sequence)) return;
      // Keep the charged slot until the peer replies or the socket closes.
      reply.reject(signal.reason);
      this.#unreferenced.add(sequence);
      this.#activity();
      if (this.signal.aborted) return;
      const next = ++this.#sent;
      try { this.#write({ ...frame, sequence: next, request: next, operation: peerOperation.reset, length: 0 }, empty); }
      catch (error) { this.close(error); }
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      try { this.#write(frame, body); }
      catch (error) { this.close(error); }
      return await reply.promise;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  #read() {
    // Bytes of a frame still arriving count as hearing from the peer, so a slow link carrying a large body stays open.
    this.#heard = performance.now();
    try {
      while (!this.signal.aborted) {
        if (this.#header === undefined) {
          const bytes: unknown = this.#socket.read(peerHeaderBytes);
          if (bytes === null) break;
          if (!Buffer.isBuffer(bytes)) throw new Error("Peer frame header is not binary");
          const frame = decodePeerHeader(bytes);
          if (frame.sequence !== ++this.#received || !frame.stream || frame.tag.some(value => value !== 0)) {
            throw new Error("Invalid peer TLS sequence, stream or tag");
          }
          this.#header = frame;
        }
        const frame = this.#header;
        const body: unknown = frame.length ? this.#socket.read(frame.length) : empty;
        if (body === null) break;
        if (!Buffer.isBuffer(body) || body.length !== frame.length) throw new Error("Truncated peer frame");
        this.#header = undefined;
        if (frame.direction === 1) this.#acceptReply(frame, body);
        else this.#acceptCall(frame, body);
      }
    } catch (error) {
      this.close(error);
    }
  }

  #acceptReply(frame: PeerHeader, body: Buffer) {
    const pending = this.#pending.get(frame.request);
    if (!pending || pending.frame.stream !== frame.stream || pending.frame.operation !== frame.operation ||
        pending.frame.handle !== frame.handle || pending.frame.offset !== frame.offset || pending.frame.requested !== frame.requested ||
        (frame.operation === peerOperation.read && frame.length > frame.requested) || (frame.error && body.length)) {
      throw new Error("Peer reply does not match its call");
    }
    this.#pending.delete(frame.request);
    this.#unreferenced.delete(frame.request);
    this.#activity();
    const count = this.#outgoing.get(frame.stream);
    if (count === 1) this.#outgoing.delete(frame.stream);
    else if (count) this.#outgoing.set(frame.stream, count - 1);
    if (frame.error) pending.reply.reject(new PeerReplyError(frame.error));
    else pending.reply.resolve(body);
    for (const waiting of this.#idle) waiting.resolve();
  }

  #acceptCall(frame: PeerHeader, body: Buffer) {
    if ((frame.stream >= 0x80000000) === this.#localHigh || frame.sequence !== frame.request || frame.error) {
      throw new Error("Invalid remote peer stream operation");
    }
    if (frame.operation === peerOperation.echo) {
      if (body.length) throw new Error("Peer echo carries a body");
      if (frame.handle === retiringHandle) this.#retiring = true;
      this.#write({ ...frame, sequence: ++this.#sent, direction: 1, length: 0 }, empty);
      return;
    }
    const current = this.#incoming.get(frame.stream);
    if (frame.operation === peerOperation.reset) {
      if (body.length) throw new Error("Peer reset carries a body");
      current?.lifetime.abort(new Error("Peer cancelled the stream"));
      void this.#handler(frame, empty, this.signal).catch(error => this.close(error));
      return;
    }
    const entry = current ?? { count: 0, lifetime: new AbortController() };
    if (this.#activeFrames >= credit || entry.count >= streamCredit) throw new Error("Peer exceeded frame credit");
    this.#activeFrames++;
    this.#activity();
    entry.count++;
    this.#incoming.set(frame.stream, entry);
    const signal = AbortSignal.any([this.signal, entry.lifetime.signal]);
    void Promise.resolve().then(() => this.#handler(frame, body, signal)).then(result => {
      if (this.signal.aborted) return;
      const response = result.body ?? empty;
      if (response.byteLength > peerBulkBytes) throw new Error("Peer reply exceeds frame capacity");
      this.#write({ ...frame, sequence: ++this.#sent, direction: 1, error: result.error ?? 0,
        length: response.byteLength }, response);
    }).catch(error => this.close(error)).finally(() => {
      this.#activeFrames--;
      this.#activity();
      if (--entry.count === 0) this.#incoming.delete(frame.stream);
    });
  }

  close(reason: unknown = new Error("Peer session closed")) {
    if (this.signal.aborted) return;
    this.#lifetime.abort(reason);
    clearInterval(this.#keepalive);
    this.#socket.destroy();
    const error = new PeerDispatchError(reason);
    for (const pending of this.#pending.values()) pending.reply.reject(error);
    this.#pending.clear();
    this.#unreferenced.clear();
    this.#outgoing.clear();
    for (const waiting of this.#idle) waiting.reject(reason);
  }
}
