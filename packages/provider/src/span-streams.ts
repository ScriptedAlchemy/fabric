import { setTimeout as delay } from "node:timers/promises";
import type { JobId, JobTransfer, ProviderId, SpanStreamBytes } from "@fabric/contract";
import { peerBulkBytes, peerOperation } from "@fabric/contract/peer";
import type { PeerJobWriter } from "@fabric/contract/peer";
import { encodeSpanPeerOpen, parseSpanPeerOpen, SpanFrameReader, spanControlBytes, spanDataBytes, spanDataHeaderBytes, spanFrameParts, spanPeerControl, spanWindowBytes } from "@fabric/contract/span";
import type { SpanAgentFrame, SpanFrame, SpanJob, SpanSpawn } from "@fabric/contract/span";
import type { PeerCommandHeader, PeerReply, PeerSession } from "@fabric/peer";
import { peerKeepaliveMs, PeerReplyError } from "@fabric/peer/frames";
import { errorMessage } from "@fabric/contract/wire";

const maxRoutes = 256;
// A route can hold a full window for each of stdin, stdout and stderr. The rest is for root I/O and control frames.
const queueLimit = (routes: number) => (routes * 3 + 32) * spanWindowBytes;
const maxPendingSpawns = 8 * spanControlBytes;
const batchBytes = 256 * 1024;
const batchFrames = 256;
const unknownJob = 2;
const invalidLink = 22;
const routeRefused = "The Span provider has no free process stream windows";

type ByteCounts = { -readonly [K in keyof SpanStreamBytes]: SpanStreamBytes[K] };
const bytes = (): ByteCounts => ({ stdout: 0, stderr: 0, credit: 0 });

function count(totals: ByteCounts, frame: SpanFrame) {
  if (frame.t === "in") totals.stdin = (totals.stdin ?? 0) + frame.data.length;
  if (frame.t === "out") totals[frame.fd === 1 ? "stdout" : "stderr"] += frame.data.length;
  if (frame.t === "credit" && frame.fd !== 0) totals.credit += frame.bytes;
}

interface Budget {
  readonly maxRoutes: number;
  readonly maxQueued: number;
  queued: number;
  pending: number;
  routes: number;
}

type StreamData = Extract<SpanFrame, { t: "in" | "out" | "credit" }>;

/** A queued frame. A stream's data and credit stay open to more of the same until they are written. */
interface Queued {
  size: number;
  readonly encode: () => Uint8Array;
  readonly done?: () => void;
  readonly open?: OpenFrame;
}

const isStreamData = (frame: SpanFrame): frame is StreamData => frame.t === "in" || frame.t === "out" || frame.t === "credit";
const streamKey = (frame: StreamData) => frame.id + frame.t + ("fd" in frame ? frame.fd : "");
const streamKeys = (id: string) => ["in", "out1", "out2", "credit0", "credit1", "credit2"].map(kind => id + kind);

class OpenFrame {
  readonly key: string;
  readonly #frame: StreamData;
  #payload = Buffer.alloc(0);
  #length = 0;

  constructor(frame: StreamData) {
    this.key = streamKey(frame);
    this.#frame = frame;
    if (frame.t === "credit") this.#length = frame.bytes;
    else {
      this.#payload = Buffer.from(frame.data);
      this.#length = frame.data.length;
    }
  }

  get frame(): StreamData {
    return this.#frame.t === "credit" ? { ...this.#frame, bytes: this.#length }
      : { ...this.#frame, data: this.#payload.subarray(0, this.#length) };
  }

  /** Bytes on the wire. */
  get size() {
    return this.#frame.t === "credit" ? spanFrameParts(this.frame)[0]!.length : spanDataHeaderBytes + this.#length;
  }

  add(frame: StreamData) {
    const added = frame.t === "credit" ? frame.bytes : frame.data.length;
    const length = this.#length + added;
    if (length > (frame.t === "credit" ? spanWindowBytes : spanDataBytes)) return false;
    if (frame.t !== "credit") {
      if (length > this.#payload.length) {
        const grown = Buffer.allocUnsafe(Math.min(spanDataBytes, Math.max(length, 2 * this.#payload.length)));
        this.#payload.copy(grown, 0, 0, this.#length);
        this.#payload = grown;
      }
      this.#payload.set(frame.data, this.#length);
    }
    this.#length = length;
    return true;
  }
}

class FrameQueue {
  #queue: Queued[] = [];
  readonly #open = new Map<string, Queued>();
  #running: Promise<void> | undefined;
  #closed = false;
  #size = 0;

  readonly #budget: Budget;
  readonly #write: (data: Uint8Array) => Promise<void>;
  readonly #fail: (cause: unknown) => void;

  constructor(budget: Budget, write: (data: Uint8Array) => Promise<void>, fail: (cause: unknown) => void) {
    this.#budget = budget;
    this.#write = write;
    this.#fail = fail;
  }

  /**
   * Credit bounds a stream's bytes, not its frames, so a window can arrive as a million one-byte frames. Data and credit
   * join the frame of their stream that is still waiting. Any other frame of the process keeps its place among them.
   */
  push(frame: SpanFrame, done?: (sent: SpanFrame) => void) {
    if (!isStreamData(frame)) {
      if ("id" in frame) for (const key of streamKeys(frame.id)) this.#open.delete(key);
      this.enqueue(Buffer.concat(spanFrameParts(frame)), done && (() => done(frame)));
      return;
    }
    const waiting = this.#open.get(streamKey(frame));
    if (waiting?.open!.add(frame)) {
      const added = waiting.open!.size - waiting.size;
      this.#reserve(added);
      waiting.size += added;
      return;
    }
    const open = new OpenFrame(frame);
    const item: Queued = { size: open.size, open, encode: () => Buffer.concat(spanFrameParts(open.frame)),
      ...(done && { done: () => done(open.frame) }) };
    this.#add(item);
    this.#open.set(open.key, item);
  }

  enqueue(data: Uint8Array, done?: () => void) {
    this.#add({ size: data.length, encode: () => data, ...(done && { done }) });
  }

  #reserve(size: number) {
    if (this.#closed) throw new Error("Span stream writer is closed");
    if (this.#budget.queued + size > this.#budget.maxQueued) throw new Error("Span stream queue exceeded its reservation");
    this.#budget.queued += size;
    this.#size += size;
  }

  #add(item: Queued) {
    if (this.#queue.length >= 32_768) throw new Error("Span stream queue exceeded its reservation");
    this.#reserve(item.size);
    this.#queue.push(item);
    this.#start();
  }

  #start() {
    this.#running ??= Promise.resolve().then(() => this.#flush()).catch(cause => {
      this.close();
      this.#fail(cause);
    }).finally(() => {
      this.#running = undefined;
      if (this.#queue.length && !this.#closed) this.#start();
    });
  }

  async #flush() {
    while (!this.#closed && this.#queue.length) {
      let size = 0, take = 0;
      for (const item of this.#queue) {
        if (take === batchFrames || size && size + item.size > batchBytes) break;
        size += item.size;
        take++;
      }
      const batch = this.#queue.splice(0, take);
      for (const item of batch) if (item.open && this.#open.get(item.open.key) === item) this.#open.delete(item.open.key);
      const data = batch.length === 1 ? batch[0]!.encode() : Buffer.concat(batch.map(item => item.encode()), size);
      await this.#writeFragments(data);
      if (this.#closed) return;
      this.#size -= size;
      this.#budget.queued -= size;
      for (const item of batch) item.done?.();
    }
  }

  async #writeFragments(data: Uint8Array) {
    for (let at = 0; at < data.length && !this.#closed; at += batchBytes) {
      await this.#write(data.subarray(at, at + batchBytes));
    }
  }

  async idle() { while (this.#running) await this.#running; }

  close() {
    this.#closed = true;
    this.#budget.queued -= this.#size;
    this.#size = 0;
    this.#queue = [];
    this.#open.clear();
  }
}

type Route = {
  readonly pair: Pair;
  readonly sockets: number;
  refused?: true;
  readonly window: [number, number, number];
  readonly closed: [boolean, boolean, boolean];
  readonly ended: [boolean, boolean, boolean];
  stubDone?: true;
  sealed?: true;
  terminal?: true;
  pendingExit?: Extract<SpanAgentFrame, { t: "exit" }>;
  killed?: true;
  /** The caller reported this process lost. No seal follows from a lost pair. */
  lost?: true;
  wrote?: true;
  stats?: Extract<SpanAgentFrame, { t: "stats" }>;
};

type PendingSpawn = { spawn: SpanSpawn; size: number; frames: SpanAgentFrame[]; gone?: true };

function route(pair: Pair, sockets: number): Route {
  return { pair, sockets, window: [0, spanWindowBytes, spanWindowBytes], closed: [false, false, false], ended: [false, false, false] };
}

function hasUncreditedOutput(route: Route) {
  return ([1, 2] as const).some(fd => !route.closed[fd] && route.window[fd] < spanWindowBytes);
}

type StreamFrame = Extract<SpanAgentFrame, { t: "in" | "in-end" | "out" | "out-end" | "credit" | "closed" }>;

function streamFrame(route: Route, frame: StreamFrame, fromTarget: boolean) {
  const fd = "fd" in frame ? frame.fd : 0;
  if (fd === 0 && !(route.sockets & 1)) throw new Error("A placed Span process has no streamed stdin");
  const targetStream = frame.t === "out" || frame.t === "out-end" || frame.t === "credit" && fd === 0;
  // Input EOF and input receiver closure share a frame and are distinguished by direction.
  if (frame.t !== "in-end" && fromTarget !== targetStream) {
    throw new Error("Invalid placed Span stream direction");
  }
  if (frame.t === "closed") route.closed[fd] = true;
  if (frame.t === "in-end" || frame.t === "out-end") {
    if (!(route.sockets & (1 << fd))) throw new Error("Invalid placed Span stream end");
    const flags = frame.t === "in-end" && fromTarget ? route.closed : route.ended;
    if (flags[fd]) throw new Error("Duplicate placed Span stream end");
    flags[fd] = true;
  }
  if (frame.t === "out" || frame.t === "in") {
    if (route.ended[fd]) throw new Error("Placed Span stream sent data after EOF");
    if (frame.data.length > route.window[fd]) throw new Error("Placed " + (fd ? "output" : "input") + " exceeded its Span credit");
    route.window[fd] -= frame.data.length;
    if (fromTarget) route.wrote = true;
  }
  if (frame.t === "credit") {
    if (route.closed[fd] || frame.bytes > spanWindowBytes - route.window[fd]) throw new Error("Invalid placed Span credit");
    route.window[fd] += frame.bytes;
  }
}

type Connect = (provider: ProviderId, signal: AbortSignal) => Promise<PeerSession>;

class Pair {
  readonly reader = new SpanFrameReader();
  readonly sent = bytes();
  readonly received = bytes();
  readonly #writer: FrameQueue;
  readonly roots = new Set<string>();
  readonly killedRoots = new Set<string>();
  readonly #lifetime = new AbortController();
  readonly #release: () => void;
  #sequence = 0n;
  #next = 1n;
  #closed = false;
  #inputEnded = false;
  get inputEnded() { return this.#inputEnded; }
  get closed() { return this.#closed; }

  readonly session: PeerSession;
  readonly member: SpanStreams;
  readonly #outgoing: number;

  constructor(session: PeerSession, outgoing: number, member: SpanStreams, budget: Budget, release: () => void) {
    this.session = session;
    this.#outgoing = outgoing;
    this.member = member;
    const held = session.frames.retain();
    this.#release = () => {
      held();
      release();
      session.frames.signal.removeEventListener("abort", this.#lost);
    };
    session.frames.signal.addEventListener("abort", this.#lost, { once: true });
    this.#writer = new FrameQueue(budget, body => this.#exchange(body), this.#lost);
  }

  async #exchange(body?: Uint8Array) {
    const deadline = setTimeout(() => this.#lifetime.abort(new Error("Span provider link acknowledgement timed out")), 3 * peerKeepaliveMs);
    try {
      await this.session.frames.exchange({ operation: peerOperation.spanLink, stream: this.#outgoing,
        ...(body ? { handle: spanPeerControl.frames, offset: ++this.#sequence, body } : { handle: spanPeerControl.end }) },
        this.#lifetime.signal, { reserveControl: !!body });
    } finally {
      clearTimeout(deadline);
    }
  }

  readonly #lost = (cause: unknown) => {
    if (!this.#closed) this.member.linkLost(this.session.peer, this.session.frames.signal.aborted ? this.session.frames.signal.reason : cause);
  };

  read(sequence: bigint, body: Buffer) {
    if (this.#closed || this.#inputEnded || sequence !== this.#next++ || !body.length || body.length > peerBulkBytes) {
      throw new Error("Invalid Span link sequence");
    }
    this.reader.push(body, frame => {
      if (this.#closed) return false;
      this.member.fromPeer(this, frame);
      count(this.received, frame);
    });
  }

  send(frame: SpanFrame, delivered?: () => void) {
    if (this.#closed) return;
    this.#writer.push(frame, isStreamData(frame) ? sent => count(this.sent, sent) : delivered);
  }

  idle() { return this.#writer.idle(); }

  finishInput() {
    if (this.#inputEnded) throw new Error("Duplicate Span link end");
    this.reader.finish();
    this.#inputEnded = true;
  }

  async end() {
    await this.idle();
    this.member.signal.throwIfAborted();
    await this.#exchange();
    this.finishInput();
  }

  close(lost: boolean) {
    if (this.#closed) return;
    this.#closed = true;
    this.#writer.close();
    this.#lifetime.abort(new Error("Span link closed"));
    this.#release();
    if (lost && !this.session.frames.signal.aborted) {
      void this.session.frames.exchange({ operation: peerOperation.spanLink, stream: this.#outgoing,
        handle: spanPeerControl.end, requested: 1 }, AbortSignal.timeout(1000), { unref: true }).catch(() => {});
    }
  }

  transfer(): JobTransfer {
    const { peer, link } = this.session;
    return { kind: "span-link", protocol: "tls", peer, links: [link], sent: { ...this.sent }, received: { ...this.received } };
  }
}

class SpanStreams {
  readonly origin: boolean;
  readonly #stdout = new SpanFrameReader();
  readonly #stdin = new SpanFrameReader();
  readonly #input = Promise.withResolvers<PeerJobWriter>();
  readonly #guest: FrameQueue;
  readonly #caller: FrameQueue;
  readonly #pairs = new Map<ProviderId, Pair>();
  readonly #routes = new Map<string, Route>();
  readonly #roots = new Set<string>();
  readonly #pending = new Map<string, PendingSpawn>();
  #pendingBytes = 0;
  #agentBytes: number;
  #ended = false;
  #ending = false;
  #ready = false;
  #failure: Error | undefined;

  readonly roster: SpanJob;
  readonly owner: ProviderId;
  readonly #controller: AbortController;
  readonly #budget: Budget;
  readonly #unregister: () => void;
  readonly #admitted = Promise.withResolvers<void>();

  constructor(roster: SpanJob, owner: ProviderId, self: ProviderId, controller: AbortController, budget: Budget,
    unregister: () => void, send: (data: Uint8Array) => void | Promise<void>) {
    this.roster = roster;
    this.owner = owner;
    this.#controller = controller;
    this.#budget = budget;
    this.#unregister = unregister;
    this.origin = roster.jobs[0]!.provider === self;
    this.#agentBytes = roster.agentBytes;
    this.#guest = new FrameQueue(budget, async data => (await this.#input.promise).write(data), cause => this.fail(cause));
    void this.#input.promise.catch(() => {});
    this.#caller = new FrameQueue(budget, async data => {
      await this.#admitted.promise;
      if (!this.#ended && !this.signal.aborted) await send(data);
    }, cause => this.fail(cause));
  }

  get signal() { return this.#controller.signal; }
  get failure() { return this.#failure; }

  admitted() {
    this.#admitted.resolve();
    if (this.roster.jobs.length === 1) this.#linksReady();
  }

  attach(writer: PeerJobWriter) { this.#input.resolve(writer); }

  pair(peer: ProviderId) { return this.#pairs.get(peer); }

  bind(pair: Pair) {
    if (this.#ending || this.signal.aborted || this.#pairs.has(pair.session.peer)) throw new Error("Span peer is already bound or closing");
    this.#pairs.set(pair.session.peer, pair);
    if (this.#pairs.size === (this.origin ? this.roster.jobs.length - 1 : 1)) {
      this.#linksReady();
    }
  }

  #linksReady() {
    this.#ready = true;
    this.#caller.push({ t: "links-ready" });
  }

  /** The origin goes on without a lost peer once every link is up. Any other member has only the origin and ends. */
  linkLost(peer: ProviderId, cause: unknown) {
    const error = "Span provider link to " + peer + " failed: " + errorMessage(cause);
    const pair = this.#pairs.get(peer);
    if (!this.origin || !this.#ready || !pair) return this.fail(new Error(error, { cause }));
    if (pair.closed) return;
    this.#dropPair(pair);
    // A link that had already finished lost nothing. Otherwise the hub ends the member's processes as lost and places
    // nothing more there.
    if (!pair.inputEnded && !this.signal.aborted && !this.#ended) this.#caller.push({ t: "member-lost", provider: peer, error });
  }

  /** Closes a lost peer's link. A route the hub already ended as lost waits for no seal from it. */
  #dropPair(pair: Pair) {
    pair.close(true);
    for (const [id, placed] of this.#routes) if (placed.pair === pair && placed.lost) this.#terminal(id, placed);
  }

  /** The members of an opening Span dial its origin, and from now on they would reach the build that replaces this one. */
  replaced() {
    if (this.origin && this.#pairs.size < this.roster.jobs.length - 1) this.fail(new Error("This provider was updated while the Span was opening. Open it again"));
  }

  fail(cause: unknown) {
    if (this.signal.aborted || this.#ended) return;
    this.#failure = cause instanceof Error ? cause : new Error(errorMessage(cause));
    this.#controller.abort(this.#failure);
  }

  async write(data: Uint8Array) {
    this.signal.throwIfAborted();
    try {
      const bootstrap = Math.min(this.#agentBytes, data.length);
      if (bootstrap) {
        this.#agentBytes -= bootstrap;
        this.#guest.enqueue(data.subarray(0, bootstrap));
      }
      this.#stdin.push(data.subarray(bootstrap), frame => this.#fromCaller(frame));
    } catch (cause) {
      this.fail(cause);
      throw cause;
    }
  }

  async end() {
    try {
      if (this.#agentBytes) throw new Error("Span agent bootstrap ended early");
      this.#stdin.finish();
      this.#ending = true;
      if (this.origin) {
        await Promise.all([...this.#pairs].filter(([, pair]) => !pair.closed).map(([peer, pair]) =>
          pair.end().catch(cause => this.linkLost(peer, cause))));
      } else for (const pair of this.#pairs.values()) {
        if (!pair.inputEnded) throw new Error("Span link still open at guest shutdown");
      }
      await this.#guest.idle();
      this.signal.throwIfAborted();
      await (await this.#input.promise).end();
    } catch (cause) {
      this.fail(new Error("Span provider link shutdown failed: " + errorMessage(cause), { cause }));
      throw cause;
    }
  }

  output(data: Uint8Array) {
    if (this.signal.aborted) return;
    try { this.#stdout.push(Buffer.from(data), frame => this.#fromAgent(frame)); }
    catch (cause) { this.fail(cause); }
  }

  async finish() {
    if (!this.signal.aborted) {
      this.#stdout.finish();
      if (!this.origin) await Promise.all([...this.#pairs.values()].map(pair => pair.idle()));
      await this.#caller.idle();
    }
    if (this.#failure) throw this.#failure;
    return [...this.#pairs.values()].map(pair => pair.transfer());
  }

  dispose() {
    if (this.#ended) return;
    this.#ended = true;
    this.#unregister();
    this.#admitted.resolve();
    this.#input.reject(new Error("Span guest input closed"));
    this.#guest.close();
    this.#caller.close();
    for (const pair of this.#pairs.values()) pair.close(this.signal.aborted || !this.#ending);
    for (const id of this.#routes.keys()) this.#removeRoute(id);
    this.#budget.routes -= this.#pending.size;
    this.#budget.pending -= this.#pendingBytes;
    this.#pending.clear();
  }

  #addRoute(id: string, pair: Pair, sockets = 0) {
    if (this.#routes.has(id)) throw new Error("Duplicate placed process");
    if (this.#routes.size >= this.#budget.maxRoutes) throw new Error("Span peer exceeded the per-job route limit");
    const placed = route(pair, sockets);
    if (this.#budget.routes < this.#budget.maxRoutes) this.#budget.routes++;
    else placed.refused = true;
    this.#routes.set(id, placed);
    return placed;
  }

  #removeRoute(id: string) {
    const placed = this.#routes.get(id);
    if (placed && !placed.refused) this.#budget.routes--;
    this.#routes.delete(id);
  }

  #takeSpawn(id: string) {
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    this.#budget.routes--;
    this.#pendingBytes -= pending.size;
    this.#budget.pending -= pending.size;
    return pending;
  }

  #fromCaller(frame: SpanFrame) {
    if (!this.origin || !this.#ready || this.#ending) throw new Error("Unexpected Span caller input");
    switch (frame.t) {
      case "spawn":
        if (!frame.supervise || this.#roots.has(frame.id)) throw new Error("Invalid Span root spawn");
        this.#roots.add(frame.id);
        this.#guest.push(frame);
        return;
      case "capacity": this.#guest.push(frame); return;
      case "member-lost": {
        const pair = this.#pairs.get(frame.provider);
        if (!pair) throw new Error("Span loss names an unknown member");
        this.#dropPair(pair);
        return;
      }
      case "placed": {
        const pending = this.#takeSpawn(frame.id);
        const pair = this.#pairs.get(frame.provider);
        if (!pending || !pair) throw new Error("Invalid Span placement");
        const placed = this.#addRoute(frame.id, pair, pending.spawn.sockets ?? 0);
        if (pending.gone) placed.stubDone = true;
        const root = pending.spawn.root!;
        pair.roots.add(root);
        if (pending.gone || pending.frames.some(held => held.t === "signal" && held.signal === 9)) {
          placed.killed = true;
          pair.send({ t: "skip", id: frame.id, root });
        } else {
          pair.send(pending.spawn);
          for (const held of pending.frames) this.#returnToTarget(placed, held);
        }
        return;
      }
      case "route-signal": {
        const pair = this.#pairs.get(frame.provider);
        const placed = this.#routes.get(frame.id);
        if (!pair || (placed ? placed.pair !== pair : !pair.roots.has(frame.id))) return;
        if (frame.signal === 9 && placed) placed.killed = true;
        pair.send({ t: "signal", id: frame.id, signal: frame.signal });
        return;
      }
      case "stats":
      case "exit": {
        const placed = this.#routes.get(frame.id);
        if (frame.t === "exit" && "signal" in frame && frame.lost) {
          const pending = this.#takeSpawn(frame.id);
          if (!pending && !placed) throw new Error("Span loss names an unknown process");
          if (placed) {
            placed.killed = placed.lost = true;
            delete placed.pendingExit;
          }
          this.#guest.push(frame);
          if (placed && (placed.sealed || placed.pair.closed)) this.#terminal(frame.id, placed);
          return;
        }
        if (!placed?.sealed || placed.terminal) throw new Error("Span terminal arrived before its output seal");
        // The origin agent counts the process until its exit, so that goes to it even after the stub has gone.
        if (frame.t === "exit" && "error" in frame && placed.killed) {
          this.#guest.push({ t: "exit", id: frame.id, signal: 9, lost: true });
        } else if (frame.t === "exit" && !("error" in frame) && !placed.stubDone && hasUncreditedOutput(placed)) {
          placed.pendingExit = frame;
        } else this.#guest.push(frame);
        if (frame.t === "exit") this.#terminal(frame.id, placed);
        return;
      }
      case "in": case "in-end": case "credit": case "closed": case "signal":
        if (!this.#roots.has(frame.id)) throw new Error("Span caller input names an unknown root");
        this.#guest.push(frame);
        return;
      default: throw new Error("Unexpected Span caller frame " + frame.t);
    }
  }

  #terminal(id: string, placed: Route) {
    placed.terminal = true;
    if (placed.stubDone) this.#retire(id, placed);
  }

  #retire(id: string, placed: Route) {
    placed.pair.send({ t: "retire", id });
    this.#removeRoute(id);
  }

  #returnToTarget(placed: Route, frame: SpanAgentFrame) {
    if (frame.t === "in" || frame.t === "in-end" || frame.t === "credit" || frame.t === "closed") streamFrame(placed, frame, false);
    else if (frame.t !== "signal") throw new Error("Invalid Span stub frame");
    if (frame.t === "signal" && frame.signal === 9) placed.killed = true;
    placed.pair.send(frame);
    if (placed.pendingExit && !hasUncreditedOutput(placed)) {
      this.#guest.push(placed.pendingExit);
      delete placed.pendingExit;
    }
  }

  #fromAgent(frame: SpanFrame) {
    if (frame.t === "hello" || !this.origin && frame.t === "load") {
      this.#caller.push(frame);
      return;
    }
    if (!this.#ready || !("id" in frame)) throw new Error("Unexpected Span agent frame " + frame.t);
    if (this.origin) {
      if (frame.t === "spawn" && !frame.supervise && frame.root && this.#roots.has(frame.root)) {
        if (this.#ending) return;
        const size = spanFrameParts(frame)[0]!.length;
        if (this.#pending.has(frame.id) || this.#routes.has(frame.id) || this.#roots.has(frame.id)) throw new Error("Duplicate Span spawn");
        if (this.#budget.pending + size > maxPendingSpawns || this.#budget.routes >= this.#budget.maxRoutes) {
          this.#caller.push({ t: "skip", id: frame.id, root: frame.root });
          this.#guest.push({ t: "exit", id: frame.id, error: routeRefused, neverStarted: true });
          return;
        }
        this.#budget.routes++;
        this.#pendingBytes += size;
        this.#budget.pending += size;
        this.#pending.set(frame.id, { spawn: frame, size, frames: [] });
        this.#caller.push(frame);
        return;
      }
      if (this.#roots.has(frame.id) && (frame.t === "out" || frame.t === "stats" || frame.t === "exit" || frame.t === "credit" && frame.fd === 0)) {
        this.#caller.push(frame);
        return;
      }
      if (this.#ending) return;
      const placed = this.#routes.get(frame.id);
      const pending = this.#pending.get(frame.id);
      if (frame.t === "stub-done") {
        if (pending) pending.gone = true;
        if (placed) {
          placed.stubDone = true;
          // No stub is left to return the credit the exit was waiting for.
          if (placed.pendingExit) this.#guest.push(placed.pendingExit);
          if (placed.terminal) this.#retire(frame.id, placed);
        }
        return;
      }
      if (frame.t === "in" || frame.t === "in-end" || frame.t === "signal" || frame.t === "closed" || frame.t === "credit" && frame.fd !== 0) {
        if (placed) this.#returnToTarget(placed, frame);
        else if (pending) {
          if (pending.frames.length >= 64 || frame.t === "credit" || frame.t === "in" || frame.t === "in-end") throw new Error("Invalid Span stub frames before placement");
          pending.frames.push(frame);
        }
        return;
      }
      throw new Error("Invalid origin Span agent frame " + frame.t);
    }
    const placed = this.#routes.get(frame.id);
    if (!placed || placed.terminal) throw new Error("Span agent output names an unknown process");
    if (placed.refused) {
      if (frame.t !== "exit" || !("signal" in frame) || frame.signal !== 9) throw new Error("Expected a skipped Span exec");
      this.#exitAfterOutput(placed, placed.killed ? frame : { t: "exit", id: frame.id, error: routeRefused, neverStarted: true });
      return;
    }
    if (frame.t === "out" || frame.t === "out-end" || frame.t === "credit" || frame.t === "in-end") {
      streamFrame(placed, frame, true);
      if (!placed.pair.inputEnded) placed.pair.send(frame);
    } else if (frame.t === "stats") {
      if (placed.stats) throw new Error("Duplicate placed process stats");
      placed.stats = frame;
    } else if (frame.t === "exit") {
      if ("error" in frame && frame.neverStarted && (placed.stats || placed.wrote)) {
        throw new Error("An executed process reported that it never started");
      }
      this.#exitAfterOutput(placed, frame);
    } else throw new Error("Invalid target Span agent frame " + frame.t);
  }

  #exitAfterOutput(placed: Route, frame: Extract<SpanAgentFrame, { t: "exit" }>) {
    placed.terminal = true;
    if (placed.pair.inputEnded) {
      this.#caller.push({ t: "exit", id: frame.id, signal: 9, lost: true });
      return;
    }
    placed.pair.send({ t: "seal", id: frame.id }, () => {
      if (this.signal.aborted || this.#ended) return;
      if (placed.stats) this.#caller.push(placed.stats);
      this.#caller.push(frame);
    });
  }

  fromPeer(pair: Pair, frame: SpanFrame) {
    this.signal.throwIfAborted();
    if (!("id" in frame)) throw new Error("Unexpected Span link frame " + frame.t);
    if (this.origin) {
      const placed = this.#routes.get(frame.id);
      if (!placed || placed.pair !== pair || placed.sealed) throw new Error("Span link output names an invalid route");
      if (frame.t === "seal") { placed.sealed = true; return; }
      if (frame.t !== "out" && frame.t !== "out-end" && frame.t !== "credit" && frame.t !== "in-end") throw new Error("Invalid Span link output direction");
      streamFrame(placed, frame, true);
      if (!placed.stubDone && (frame.t !== "out" || !placed.closed[frame.fd])) this.#guest.push(frame);
      return;
    }
    if (frame.t === "skip" || frame.t === "spawn" && !frame.supervise && frame.root) {
      const root = frame.root!;
      pair.roots.add(root);
      const placed = this.#addRoute(frame.id, pair, frame.t === "spawn" ? frame.sockets : 0);
      if (frame.t === "skip" || pair.killedRoots.has(root)) placed.killed = true;
      this.#guest.push(placed.refused || placed.killed ? { t: "skip", id: frame.id, root } : frame);
      return;
    }
    const placed = this.#routes.get(frame.id);
    if (frame.t === "signal" && frame.signal === 9 && pair.roots.has(frame.id)) {
      pair.killedRoots.add(frame.id);
      this.#guest.push(frame);
      return;
    }
    if (!placed || placed.pair !== pair) {
      if (frame.t === "signal" && frame.signal === 9) return;
      throw new Error("Span link control names an invalid route");
    }
    if (frame.t === "retire" && placed.terminal) {
      this.#removeRoute(frame.id);
    } else if (frame.t === "in" || frame.t === "in-end" || frame.t === "credit" || frame.t === "closed" || frame.t === "signal") {
      if (frame.t !== "signal") streamFrame(placed, frame, false);
      else if (frame.signal === 9) placed.killed = true;
      if (!placed.terminal) this.#guest.push(frame);
    } else throw new Error("Invalid Span link control direction");
  }
}

export function spanStreams(self: ProviderId, connect: Connect, routes = maxRoutes) {
  const members = new Map<JobId, SpanStreams>();
  const links = new WeakMap<PeerSession, Map<number, Pair>>();
  const budget: Budget = { maxRoutes: routes, maxQueued: queueLimit(routes), routes: 0, queued: 0, pending: 0 };

  function bind(member: SpanStreams, session: PeerSession, incoming: number, outgoing: number) {
    let streams = links.get(session);
    if (!streams) links.set(session, streams = new Map());
    if (streams.has(incoming) || member.pair(session.peer)) throw new Error("Duplicate Span link");
    const boundStreams = streams;
    const pair = new Pair(session, outgoing, member, budget, () => boundStreams.delete(incoming));
    try { member.bind(pair); }
    catch (cause) { pair.close(false); throw cause; }
    streams.set(incoming, pair);
  }

  function add(roster: SpanJob, id: JobId, owner: ProviderId, controller: AbortController, send: (data: Uint8Array) => void | Promise<void>) {
    if (members.has(id) || roster.jobs.find(member => member.job === id)?.provider !== self) throw new Error("Invalid Span member job");
    const member = new SpanStreams(roster, owner, self, controller, budget, () => members.delete(id), send);
    members.set(id, member);
    const origin = roster.jobs[0]!;
    if (!member.origin) void (async () => {
      const signal = member.signal;
      const session = await connect(origin.provider, signal);
      const outgoing = session.frames.newStream();
      const body = encodeSpanPeerOpen({ origin: origin.job, target: id, owner });
      for (;;) {
        let reply;
        try {
          reply = await session.frames.exchange({ operation: peerOperation.spanLink, stream: outgoing, handle: spanPeerControl.open, body }, signal);
        } catch (cause) {
          if (!(cause instanceof PeerReplyError) || cause.errno !== unknownJob) throw cause;
          await delay(50, undefined, { signal });
          continue;
        }
        if (reply.length !== 4 || !reply.readUInt32LE()) throw new Error("Invalid Span link binding reply");
        bind(member, session, reply.readUInt32LE(), outgoing);
        return;
      }
    })().catch(cause => member.linkLost(origin.provider, cause));
    return member;
  }

  async function handle(session: PeerSession, frame: PeerCommandHeader, body: Buffer, signal: AbortSignal): Promise<PeerReply> {
    if (signal.aborted) return { error: invalidLink };
    if (frame.handle === spanPeerControl.open) {
      try {
        if (frame.offset || frame.requested) return { error: invalidLink };
        const { origin, target, owner } = parseSpanPeerOpen(body);
        const member = members.get(origin);
        if (!member) return { error: unknownJob };
        if (!member.origin || origin === target || member.owner !== owner ||
            member.roster.jobs.find(entry => entry.job === target)?.provider !== session.peer) {
          return { error: invalidLink };
        }
        const outgoing = session.frames.newStream();
        bind(member, session, frame.stream, outgoing);
        const reply = Buffer.alloc(4);
        reply.writeUInt32LE(outgoing);
        return { body: reply };
      } catch { return { error: invalidLink }; }
    }
    const pair = links.get(session)?.get(frame.stream);
    if (!pair) return { error: invalidLink };
    if (frame.handle === spanPeerControl.end && !body.length && !frame.offset && frame.requested <= 1) {
      if (frame.requested === 1) {
        pair.member.linkLost(session.peer, new Error("Peer ended the Span link"));
        pair.close(false);
      } else if (pair.member.origin) return { error: invalidLink };
      else {
        try {
          pair.finishInput();
          await pair.idle();
          pair.member.signal.throwIfAborted();
        } catch (cause) {
          pair.member.linkLost(session.peer, cause);
          return { error: invalidLink };
        }
      }
      return {};
    }
    if (frame.handle !== spanPeerControl.frames || frame.requested) return { error: invalidLink };
    try { pair.read(frame.offset, body); }
    catch (cause) {
      pair.member.linkLost(session.peer, cause);
      return { error: invalidLink };
    }
    return {};
  }

  return { add, handle, replaced() { for (const member of members.values()) member.replaced(); } };
}
