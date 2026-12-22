import { randomUUID } from "node:crypto";
import { parseSpanControl, SpanFrameReader, spanDataBytes, spanFrameParts, spanWindowBytes, spanWire } from "@fabric/contract/span";
import type { SpanFrame, SpanHello, SpanJob, SpanSpawn, SpanStatus } from "@fabric/contract/span";
import { parseJobId } from "@fabric/contract";
import type { GuestReceipt, ProviderId } from "@fabric/contract";
import { jobInputWindowBytes } from "@fabric/contract/peer";
import type { PeerJobWriter } from "@fabric/contract/peer";
import { errorMessage } from "@fabric/contract/wire";
import { untilAbort } from "./abort.ts";

export interface SpanProvider {
  id: ProviderId;
  name: string;
}

export interface SpanProcessRecord {
  id: string;
  member: string;
  provider: SpanProvider;
  argv0: string;
  label?: string;
  start: number;
  end: number;
  userMs: number | null;
  systemMs: number | null;
  maxRssKiB: number | null;
  exit: SpanStatus;
}

export interface SpanMemberReceipt {
  provider: SpanProvider;
  member?: string;
  onlineCpus?: number;
  backend?: GuestReceipt["backend"];
  network?: GuestReceipt["network"];
  root?: GuestReceipt["root"];
  /** Bytes the member's guest read and wrote through mounted filesystems, when its receipt reported them. */
  filesystem?: GuestReceipt["filesystem"];
  processes: number;
  cpuMs: number | null;
  transfers: GuestReceipt["transfers"];
  mounts?: GuestReceipt["mounts"];
  warning?: string;
  timings: {
    admissionMs?: number;
    bootedMs?: number;
    agentDeliveryMs?: number;
    guest?: GuestReceipt["timings"];
  };
}

/** What a span reports when it closes: every process it ran and what each member did. */
export interface SpanReport {
  error?: string;
  records: SpanProcessRecord[];
  members: SpanMemberReceipt[];
}

/** A span opened for one command: that command's exit and the span's report. */
export interface SpanResult extends SpanReport {
  exit: SpanStatus;
}

/**
 * One command's exit, with records for its root and for the processes placed on other members while it ran that had
 * exited when the run settled. A process still running then is recorded only in the span's report.
 */
export interface SpanRun {
  exit: SpanStatus;
  records: SpanProcessRecord[];
}

export interface SpanRoutingSnapshot {
  activeProcesses: number;
  rootOwners: number;
}

type Phase = "starting" | "running" | "draining" | "failed";
type WriteBatch = { chunks: Uint8Array[]; bytes: number; done: Promise<void> };

interface Member {
  provider: SpanProvider;
  hello?: SpanHello;
  linksReady?: true;
  outstanding: number;
  /** The processes this member reported running at its last load frame. Zero until it reports. */
  running: number;
  /** Spawns the hub has sent this member. The member numbers them by the order it receives them, and so does the hub. */
  dispatched: number;
  /** The numbers of the spawns no report counts yet and that have not exited. A report counts the first `started` of them. */
  unreported: Set<number>;
  writer?: PeerJobWriter;
  sending: Promise<void>;
  writes: Set<Promise<void>>;
  writeBytes: number;
  batch?: WriteBatch;
  frames: SpanFrameReader;
  receipt?: GuestReceipt;
  backend?: GuestReceipt["backend"];
  ended: boolean;
  /** Set when the span went on without this member. */
  lost?: true;
  /** Ends this member's guest alone. */
  cancelled: AbortController;
  rootStagingMs?: number;
  prepared?: true;
  admissionMs?: number;
  bootedMs?: number;
  deliveryAt?: number;
  helloAt?: number;
  warning?: string;
}

interface Process {
  target: Member;
  argv0: string;
  label?: string;
  start: number;
  /** The number the target counts this spawn by: the order it receives them in. */
  seq: number;
  state: "running" | "exited";
  streams?: { available: [number, number, number]; closed: [boolean, boolean, boolean] };
  usage?: Extract<SpanFrame, { t: "stats" }>;
  /** Whether this is a command's root process, which runs in the origin. */
  supervised: boolean;
  /** The command root this process belongs to. */
  rootId: string;
  /** Whether this root refused further placements after it was cancelled. Kept without retaining run I/O. */
  killed?: true;
  /** The command that placed or started this process, until the process exits or the command settles. */
  root?: Root;
}

/** Compact cancellation ownership for a root after its full routing state is gone. */
interface RootOwnership {
  killed?: true;
}

/** A command passed to run() and the state of its root process. */
interface Root {
  id: string;
  io: SpanRunIo;
  input: AbortController;
  inputCredit: PromiseWithResolvers<void>;
  output: { 1: Promise<void>; 2: Promise<void> };
  records: SpanProcessRecord[];
  exit: PromiseWithResolvers<SpanStatus>;
  /** The root and the processes placed for this command that have not exited. */
  running: Set<string>;
  /** Members that may still have a descendant after its placed parent exits. */
  usedMembers: Set<Member>;
  /** Set when the command is killed, with what its run rejects with. */
  killed?: { reason: unknown };
  stopped: PromiseWithResolvers<void>;
  /** Resolves when nothing in running is left. */
  quiet: PromiseWithResolvers<void>;
}

export type SpanSubmit = (provider: SpanProvider, io: {
  signal: AbortSignal;
  span: SpanJob;
  agent: Uint8Array;
  /** The provider is staging the member's root before admission. */
  stagingRoot?(): void;
  prepared?(): void;
  admitted(): void;
  booted(backend: GuestReceipt["backend"]): void;
  onStdin(writer: PeerJobWriter): void;
  stdout(bytes: Buffer): Promise<void>;
  stderr(bytes: Buffer): Promise<void>;
}) => Promise<{ receipt?: GuestReceipt } | { error: string; outcome?: "lost" | "unknown" }>;

export interface SpanOptions {
  providers: readonly SpanProvider[];
  origin: ProviderId;
  agent: (provider: SpanProvider) => Uint8Array;
  submit: SpanSubmit;
  signal: AbortSignal;
  startupMs: number;
  /** How the caller raises startupMs, named when members miss it. */
  startupHint?: string;
  diagnostic?: (provider: SpanProvider, bytes: Buffer) => void | Promise<void>;
  /** Names a placed process for the record, from the environment its exec carried. */
  processLabel?: (env: readonly string[]) => string | undefined;
  /** Observes the sizes of the hub's live routing indexes. */
  routingObserver?: (snapshot: SpanRoutingSnapshot) => void;
}

export interface SpanMember extends Omit<SpanHello, "t"> {
  provider: SpanProvider;
}

export type SpanCommand = Pick<SpanSpawn, "path" | "argv" | "env" | "cwd">;

export interface SpanRunIo {
  /** An owned sidecar can run alongside the serial command queue. */
  background?: boolean;
  onDispatch?: () => void;
  /**
   * Kills the command: SIGKILL to the root's process group in the origin, whose stubs then end the processes they
   * stand for, and to every process the hub placed on another member while the command ran. A placement the origin
   * asks for after that is refused with a kill. run() rejects with the signal's reason once all of them have exited.
   */
  signal?: AbortSignal;
  /** The command's stdin. An iterator that has not finished gets return() when the signal it was given aborts. */
  input?: (signal: AbortSignal) => AsyncIterable<Uint8Array>;
  /**
   * Takes each chunk of output. The command's writes wait while its promise is pending, and run() waits for it. An
   * abort does not: the rest of the output is discarded and the callback is not called again. close() does not wait
   * for it either. A callback that throws kills the command as an abort does, and run() rejects with its error.
   */
  output?: (fd: 1 | 2, bytes: Buffer) => boolean | void | Promise<boolean | void>;
  listenForSignals?: (send: (signal: number) => boolean) => () => void;
}

/**
 * A span whose members stay booted between commands. Commands run one at a time in the origin. close() lets the
 * commands already passed to run() finish, then ends every member and reports.
 */
export interface Span {
  /** Settles when the guests and their provider links are ready, or when the span fails first. */
  ready(): Promise<SpanMember[] | { error: string }>;
  run(command: SpanCommand, io?: SpanRunIo): Promise<SpanRun>;
  close(): Promise<SpanReport>;
  /** Settles when every member's guest job has ended, whether the span closed, failed or was cancelled. */
  ended(): Promise<void>;
}

const now = () => performance.timeOrigin + performance.now();
const label = (member: Member) => `member ${member.hello?.member ?? member.provider.name} on provider ${member.provider.name} (${member.provider.id})`;
const startupStderrBytes = 4096;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** Where a member that is not ready stopped, with the times since submission of the stages it passed. */
function startupStage(member: Member) {
  const at = (stage: string, ms: number | undefined) => ms === undefined ? [] : [`${stage} at ${seconds(ms)}`];
  const passed = [...at("root staging began", member.rootStagingMs), ...at("admitted", member.admissionMs), ...at("booted", member.bootedMs)];
  const stage = member.hello ? "waiting for provider links after hello"
    : member.bootedMs !== undefined ? "booted, waiting for hello"
    : member.admissionMs !== undefined ? "admitted, booting"
    : member.rootStagingMs !== undefined && !member.prepared ? "staging its root"
    : "waiting for admission";
  return passed.length ? `${stage} (${passed.join(", ")})` : stage;
}

export function startSpan(options: SpanOptions): Span {
  const { providers, agent, submit, diagnostic } = options;
  const cancelled = new AbortController();
  const signal = AbortSignal.any([options.signal, cancelled.signal]);
  signal.throwIfAborted();
  const members = new Map(providers.map((provider): [ProviderId, Member] =>
    [provider.id, { provider, outstanding: 0, running: 0, dispatched: 0, unreported: new Set(), frames: new SpanFrameReader(), sending: Promise.resolve(), writes: new Set(), writeBytes: 0, ended: false, cancelled: new AbortController() }]));
  const selectedOrigin = members.get(options.origin);
  if (!selectedOrigin || members.size !== providers.length) throw new Error("Span needs distinct providers and an origin among them");
  const origin = selectedOrigin;
  const roster = [origin, ...[...members.values()].filter(member => member !== origin)].map(({ provider }) => {
    const id = parseJobId(randomUUID());
    if (!id.ok) throw new Error(id.error.message);
    return { provider: provider.id, job: id.value };
  });
  const processes = new Map<string, Process>();
  const rootOwners = new Map<string, RootOwnership>();
  const startupStderr = new Map<Member, { bytes: Buffer; length: number; truncated: boolean }>();
  const records: SpanProcessRecord[] = [];
  // Commands passed to run() whose roots have not exited. The span drains when close() was called and this is empty.
  const pending = new Set<Root>();
  const ready = Promise.withResolvers<void>();
  const failing = Promise.withResolvers<SpanStatus>();
  let failure: Promise<SpanStatus> | undefined;
  let draining: Promise<void> | undefined;
  let closing = false;
  const active = new Map<string, Root>();
  let turn = Promise.resolve();
  /** Spawn frames received from the origin. The origin numbers its spawns by the order it sends them, and so does this. */
  let routed = 0;
  let phase: Phase = "starting";
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const startedAt = now();
  const startupTimer = setTimeout(() => {
    const waiting = [...members.values()].filter(member => !member.hello || !member.linksReady);
    const elapsed = now() - startedAt;
    fail(undefined, `Span timed out after ${seconds(elapsed)} of its ${seconds(options.startupMs)} startup deadline. ` +
      `${waiting.length} of ${members.size} members are not ready. ${waiting.map(member => `${label(member)}: ${startupStage(member)}.`).join(" ")} ` +
      (options.startupHint ?? "Raise startupMs to allow longer."));
  }, options.startupMs);
  const stopTimers = () => { clearTimeout(startupTimer); clearTimeout(drainTimer); };
  signal.addEventListener("abort", () => {
    stopTimers();
    startupStderr.clear();
  }, { once: true });

  function observeRouting() {
    options.routingObserver?.({ activeProcesses: processes.size, rootOwners: rootOwners.size });
  }

  function retireProcess(id: string, process: Process) {
    if (processes.get(id) !== process) return;
    processes.delete(id);
    if (process.killed) markRootKilled(process.rootId);
    // Root ownership is the compact key a detached descendant uses for a late exec. It survives the full route.
    observeRouting();
  }

  function markRootKilled(id: string) {
    const owner = rootOwners.get(id);
    if (owner) owner.killed = true;
  }

  function write(member: Member, operation: (writer: PeerJobWriter) => Promise<void>) {
    const pending = member.sending.then(() => {
      signal.throwIfAborted();
      if (!member.writer || member.ended) throw new Error("member input closed");
      return operation(member.writer);
    });
    member.sending = pending;
    return pending;
  }

  function send(member: Member, frame: SpanFrame) {
    let parts: Uint8Array[];
    try { parts = spanFrameParts(frame); }
    catch (error) { return Promise.reject(error); }
    const bytes = parts.reduce((sum, part) => sum + part.length, 0);
    const queued = member.batch;
    if (queued && queued.bytes + bytes <= 128 * 1024 && queued.chunks.length + parts.length <= 64) {
      queued.chunks.push(...parts);
      queued.bytes += bytes;
      return queued.done;
    }
    const done = Promise.withResolvers<void>();
    const batch: WriteBatch = { chunks: parts, bytes, done: done.promise };
    member.batch = batch;
    const admitted = member.sending.then(async () => {
      // Bootstrap and other frames stay ordered, while the transport accepts several writes before replying.
      while (member.writes.size && (member.writes.size >= 8 || member.writeBytes + batch.bytes > jobInputWindowBytes)) {
        await untilAbort(() => Promise.race(member.writes), signal);
      }
      signal.throwIfAborted();
      if (!member.writer || member.ended) throw new Error("member input closed");
      if (member.batch === batch) delete member.batch;
      const encoded = batch.chunks.length === 1 ? batch.chunks[0]! : Buffer.concat(batch.chunks, batch.bytes);
      member.writeBytes += batch.bytes;
      const writing = member.writer.write(encoded).finally(() => {
        member.writeBytes -= batch.bytes;
        member.writes.delete(writing);
      });
      member.writes.add(writing);
      void writing.then(done.resolve, done.reject);
    });
    member.sending = admitted;
    void admitted.catch(error => {
      if (member.batch === batch) delete member.batch;
      done.reject(error);
    });
    return done.promise;
  }

  function relay(member: Member, frame: SpanFrame) {
    if (member.lost) return Promise.resolve();
    return send(member, frame).catch(error => {
      if (phase !== "draining") fail(member, errorMessage(error));
    });
  }

  function start(frame: SpanSpawn, target: Member, root: Root | undefined) {
    const label = options.processLabel?.(frame.env);
    const supervised = frame.supervise === true;
    const rootId = supervised ? frame.id : frame.root!;
    if (supervised) rootOwners.set(frame.id, {});
    const process: Process = { ...(label !== undefined && { label }), target, argv0: frame.argv[0]!, start: now(),
      seq: ++target.dispatched, state: "running", supervised, rootId, ...(root && { root }) };
    if (supervised) process.streams = { available: [spanWindowBytes, spanWindowBytes, spanWindowBytes], closed: [false, false, false] };
    processes.set(frame.id, process);
    target.outstanding++;
    target.unreported.add(target.dispatched);
    root?.running.add(frame.id);
    root?.usedMembers.add(target);
    observeRouting();
    return send(origin, supervised ? frame : { t: "placed", id: frame.id, provider: target.provider.id });
  }

  function consume(process: Process, fd: 0 | 1 | 2, bytes: number) {
    const { available } = process.streams!;
    if (bytes > available[fd]) throw new Error(`Stream ${fd} exceeded its span credit`);
    available[fd] -= bytes;
  }

  function grant(process: Process, fd: 0 | 1 | 2, bytes: number) {
    const { available } = process.streams!;
    if (bytes > spanWindowBytes - available[fd]) throw new Error(`Stream ${fd} returned unused span credit`);
    available[fd] += bytes;
  }

  function writeRootOutput(root: Root, process: Process, fd: 1 | 2, data: Uint8Array, size: number) {
    root.output[fd] = root.output[fd].then(async () => {
      if (signal.aborted || process.streams!.closed[fd] || root.killed) return;
      const open = await root.io.output?.(fd, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
      // A killed command's credit went back when it was killed.
      if (root.killed || process.state === "exited" || phase !== "running") return;
      if (open === false) {
        process.streams!.closed[fd] = true;
        relay(origin, { t: "closed", id: root.id, fd });
      } else returnCredit(root, process, fd, size);
    }).catch(error => kill(root, error));
  }

  function end(id: string, process: Process, exit: SpanStatus) {
    process.state = "exited";
    process.target.outstanding--;
    process.target.unreported.delete(process.seq);
    const record = { id, member: process.target.hello?.member ?? process.target.provider.name, provider: process.target.provider,
      argv0: process.argv0, ...(process.label !== undefined && { label: process.label }), start: process.start, end: now(), userMs: process.usage?.userMs ?? null,
      systemMs: process.usage?.systemMs ?? null, maxRssKiB: process.usage?.maxRssKiB ?? null, exit };
    records.push(record);
    const owner = process.root;
    delete process.root;
    if (owner) {
      owner.records.push(record);
      owner.running.delete(id);
      if (owner.killed && !owner.running.size) owner.quiet.resolve();
      if (process.supervised) owner.exit.resolve(exit);
    }
  }

  function kill(root: Root, reason: unknown) {
    if (root.killed) return;
    root.killed = { reason };
    const process = processes.get(root.id);
    if (process) process.killed = true;
    markRootKilled(root.id);
    root.input.abort();
    root.stopped.resolve();
    if (!root.running.size) root.quiet.resolve();
    if (phase !== "running") return;
    for (const target of root.usedMembers) signalProcess(target, root.id);
    // Keep the per-process fallback on peers without a usable root cgroup.
    for (const id of root.running) {
      if (id !== root.id) signalProcess(processes.get(id)!.target, id);
    }
    // Output still to come is discarded. The guest's writer must not wait for credit a pending callback holds.
    if (process?.state !== "running") return;
    for (const fd of [1, 2] as const) {
      const held = spanWindowBytes - process.streams!.available[fd];
      if (held && !process.streams!.closed[fd]) returnCredit(root, process, fd, held);
    }
  }

  function signalProcess(target: Member, id: string) {
    relay(origin, target === origin ? { t: "signal", id, signal: 9 } : { t: "route-signal", id, provider: target.provider.id, signal: 9 });
  }

  function returnCredit(root: Root, process: Process, fd: 1 | 2, bytes: number) {
    grant(process, fd, bytes);
    relay(origin, { t: "credit", id: root.id, fd, bytes });
  }

  function drain() {
    if (phase !== "running") return;
    phase = "draining";
    drainTimer = setTimeout(() => fail(undefined, "Span members did not stop after the span closed"), 60_000);
    const end = (peer: Member) => write(peer, writer => writer.end()).catch(error => {
      fail(peer, "Span link shutdown failed: " + errorMessage(error));
    });
    draining = (async () => {
      await end(origin);
      if (!failure) await Promise.all([...members.values()].filter(peer => peer !== origin && !peer.lost).map(end));
    })();
  }

  function endRunning(error: string, member?: Member) {
    for (const [id, process] of [...processes]) {
      if (process.state !== "running" || (member && process.target !== member)) continue;
      end(id, process, { error });
      retireProcess(id, process);
    }
  }

  /** Go on without a member. Its processes end as lost, and new ones go to the members that are left. */
  function lose(member: Member, detail: string) {
    const error = `Span ${label(member)}: ${detail}`;
    member.lost = true;
    member.warning = error;
    for (const [id, process] of [...processes]) {
      if (process.state !== "running" || process.target !== member) continue;
      end(id, process, { error });
      // A dispatch without an exit may already have run. Only a member can confirm it could not start.
      relay(origin, { t: "exit", id, signal: 9, lost: true });
      retireProcess(id, process);
    }
    member.cancelled.abort(new Error(error));
    relay(origin, capacity());
  }

  function fail(member: Member | undefined, detail: string) {
    if (phase === "failed" || signal.aborted || member?.lost) return;
    // The root commands run in the origin, so the span can go on without any other member.
    if (phase === "running" && member && member !== origin) return lose(member, detail);
    const tail = phase === "starting" && member ? startupStderr.get(member) : undefined;
    let error = member ? `Span ${label(member)}: ${detail}` : detail;
    if (tail) {
      const stderr = tail.bytes.toString("utf8", 0, tail.length).trim();
      if (stderr) error += `\n${tail.truncated ? "[startup stderr truncated]\n" : ""}${stderr}`;
    }
    phase = "failed";
    for (const root of pending) root.input.abort();
    const notices: Promise<void>[] = [];
    for (const [id, process] of [...processes]) {
      if (process.state !== "running" || process.target !== member) continue;
      const exit = { error };
      end(id, process, exit);
      retireProcess(id, process);
      if (!process.supervised && !origin.ended) {
        // A dispatch without an exit may already have run. Only a member can confirm it could not start.
        notices.push(send(origin, { t: "exit", id, signal: 9, lost: true }));
      }
    }
    // Give the origin a chance to unblock its stubs before cancelling their guest.
    failure = (async () => {
      if (notices.length) {
        await untilAbort(() => Promise.all(notices), AbortSignal.any([signal, AbortSignal.timeout(1000)])).catch(() => {});
      }
      cancelled.abort(new Error(error));
      endRunning(error);
      return { error };
    })();
    failing.resolve(failure);
  }

  function memberEndedWithError(member: Member, detail: string, lost = false) {
    if (phase !== "draining" || lost) return fail(member, detail);
    const error = `Span ${label(member)}: ${detail}`;
    member.warning = error;
    endRunning(error, member);
  }

  /**
   * What the other members offer the origin: their vCPUs, the processes they run and the names they advertised. A member
   * runs what it last reported and what the hub sent it that no report counts yet. `routed` tells the origin which of its
   * spawns that includes.
   */
  function capacity(): SpanFrame {
    let remote = 0, running = 0;
    const names: string[] = [];
    for (const peer of members.values()) {
      if (peer === origin || peer.lost) continue;
      remote += peer.hello!.cpus;
      running += peer.running + peer.unreported.size;
      names.push(peer.hello!.member);
    }
    return { t: "capacity", remote, running, routed, members: names };
  }

  function deliver(member: Member, frame: SpanFrame) {
    if (phase === "failed" || member.lost) return;
    if (frame.t === "links-ready") {
      if (member.linksReady) throw new Error("duplicate provider link readiness");
      member.linksReady = true;
    } else if (frame.t === "hello") {
      if (member.hello) throw new Error("duplicate hello");
      member.hello = frame;
      member.helloAt = now();
    } else if (phase === "starting") {
      throw new Error(`unexpected ${frame.t} before readiness`);
    }
    if (frame.t === "hello" || frame.t === "links-ready") {
      if ([...members.values()].some(peer => !peer.hello || !peer.linksReady)) return;
      clearTimeout(startupTimer);
      startupStderr.clear();
      phase = "running";
      relay(origin, capacity());
      ready.resolve();
      return;
    }
    if (frame.t === "load") {
      if (member === origin) throw new Error("unexpected load");
      if (frame.started > member.dispatched) throw new Error("load counts spawns the hub never sent");
      member.running = frame.running;
      // The reading shows every spawn the member had started when it took it. A spawn it had not started is still ours to count.
      for (const seq of member.unreported) if (seq <= frame.started) member.unreported.delete(seq);
      // The origin compares its own load with these readings, so it hears each new one.
      if (phase === "running") relay(origin, capacity());
      return;
    }
    if (frame.t === "skip" && member === origin && rootOwners.has(frame.root)) {
      routed++;
      return;
    }
    if (frame.t === "spawn") {
      if (member !== origin || frame.supervise || processes.has(frame.id)) throw new Error("unexpected spawn");
      routed++;
      if (phase === "draining") return;
      const rootOwner = frame.root === undefined ? undefined : rootOwners.get(frame.root);
      if (!rootOwner) throw new Error(`spawn names unknown command ${frame.root}`);
      // A background exec can arrive while a different command runs. Keep its real owner,
      // but never retain that command's callbacks or change its returned records after settlement.
      const owner = frame.root === undefined ? undefined : active.get(frame.root);
      if (rootOwner.killed) {
        relay(origin, { t: "exit", id: frame.id, signal: 9, lost: true });
        return;
      }
      const peers = [...members.values()].filter(peer => peer !== origin && !peer.lost);
      let target: Member | undefined;
      if (frame.target !== undefined) {
        // A pinned process runs on the one other member that advertised the name, or nowhere. The origin checked the name
        // against the same list, so a mismatch here is never answered by another member.
        const named = peers.filter(peer => peer.hello!.member === frame.target);
        if (named.length !== 1) {
          relay(origin, { t: "exit", id: frame.id, signal: 9, lost: true });
          return;
        }
        target = named[0]!;
      } else {
        // The member with the most free vCPUs takes the process, counting the load it last reported and what the hub has sent
        // it since. A burst may take a member past its vCPUs; its kernel shares them.
        const free = (peer: Member) => peer.hello!.cpus - peer.running - peer.unreported.size;
        for (const peer of peers) if (!target || free(peer) > free(target)) target = peer;
      }
      if (!target) {
        if (members.size === 1) throw new Error("spawn without another member");
        // The origin asked before it heard that the last other member was lost.
        relay(origin, { t: "exit", id: frame.id, signal: 9, lost: true });
        return;
      }
      void start(frame, target, owner).catch(error => { if (phase !== "draining") fail(target, errorMessage(error)); });
      return;
    }

    if (frame.t !== "credit" && frame.t !== "out" && frame.t !== "stats" && frame.t !== "exit") {
      throw new Error(`unexpected ${frame.t} from a Span member`);
    }
    if (rootOwners.has(frame.id) && !processes.has(frame.id) && frame.t === "credit" && frame.fd === 0 && member === origin) return;
    const process = processes.get(frame.id);
    if (!process) throw new Error(`unknown process ${frame.id}`);
    const root = process.supervised ? process.root : undefined;
    if (frame.t === "credit") {
      if (member !== origin || !process.supervised || frame.fd !== 0) throw new Error("unexpected Span stdin credit");
      if (process.state === "exited" || phase === "draining") return;
      if (!root?.io.input) throw new Error("unexpected Span stdin credit");
      grant(process, 0, frame.bytes);
      root.inputCredit.resolve();
      root.inputCredit = Promise.withResolvers<void>();
      return;
    }
    if (member !== process.target || process.state !== "running") throw new Error(`unexpected ${frame.t} for process ${frame.id}`);
    if (frame.t === "stats") {
      if (process.usage) throw new Error(`duplicate stats for process ${frame.id}`);
      process.usage = frame;
      return;
    }
    if (frame.t === "out") {
      if (!process.supervised) throw new Error("placed output reached the Span caller");
      const size = frame.data.length;
      if (phase === "draining") return;
      consume(process, frame.fd, size);
      if (process.streams!.closed[frame.fd]) return;
      if (root?.killed) returnCredit(root, process, frame.fd, size);
      else if (root) writeRootOutput(root, process, frame.fd, frame.data, size);
      return;
    }
    const exit: SpanStatus = "status" in frame ? { status: frame.status } : "signal" in frame ? { signal: frame.signal }
      : { error: frame.error, ...(frame.neverStarted && { neverStarted: true }) };
    if (!("error" in exit || "signal" in exit && exit.signal === 9) && !process.usage) throw new Error(`missing stats for process ${frame.id}`);
    end(frame.id, process, exit);
    if (process.supervised) {
      const rootOwner = rootOwners.get(frame.id);
      if (process.killed && rootOwner) rootOwner.killed = true;
      if (!root) {
        retireProcess(frame.id, process);
        return;
      }
      root.input.abort();
      pending.delete(root);
      // A close() waiting on this command drains at once, so an exec the root left behind is never dispatched.
      if (closing && !pending.size) drain();
      retireProcess(frame.id, process);
    } else {
      if (phase === "running") {
        if (process.usage) relay(origin, process.usage);
        const uncertainStart = "error" in frame && !frame.neverStarted;
        relay(origin, uncertainStart ? { t: "exit", id: frame.id, signal: 9, lost: true } : frame);
      }
      retireProcess(frame.id, process);
    }
  }

  const jobs = [...members.values()].map(async member => {
    try {
      const submittedAt = now();
      const binary = agent(member.provider);
      const result = await submit(member.provider, {
        signal: AbortSignal.any([signal, member.cancelled.signal]), agent: binary, span: { jobs: roster, agentBytes: binary.byteLength, ...(roster.length > 1 && { wire: spanWire }) },
        stagingRoot() { delete member.prepared; member.rootStagingMs ??= now() - submittedAt; },
        prepared() { member.prepared = true; },
        admitted() { member.admissionMs = now() - submittedAt; },
        booted(backend) { member.backend = backend; member.bootedMs = now() - submittedAt; },
        onStdin(writer) {
          if (member.writer) return fail(member, "duplicate input stream");
          member.writer = writer;
          void write(member, stream => {
            member.deliveryAt = now();
            return stream.write(binary);
          }).catch(error => fail(member, errorMessage(error)));
        },
        async stdout(bytes) {
          try {
            member.frames.push(bytes, frame => {
              deliver(member, frame);
              if (signal.aborted || member.lost) return false;
            });
          } catch (error) { fail(member, errorMessage(error)); }
        },
        async stderr(bytes) {
          if (signal.aborted) return;
          if (phase === "starting" && bytes.length) {
            let tail = startupStderr.get(member);
            if (!tail) {
              tail = { bytes: Buffer.allocUnsafe(startupStderrBytes), length: 0, truncated: false };
              startupStderr.set(member, tail);
            }
            const start = Math.max(0, bytes.length - startupStderrBytes);
            const retained = Math.min(tail.length, startupStderrBytes - (bytes.length - start));
            if (retained < tail.length) tail.bytes.copyWithin(0, tail.length - retained, tail.length);
            tail.truncated ||= start > 0 || retained < tail.length;
            tail.length = retained + bytes.copy(tail.bytes, retained, start);
          }
          if (!diagnostic) return;
          try { await untilAbort(() => diagnostic(member.provider, bytes), signal); }
          catch (error) { if (!signal.aborted) fail(member, errorMessage(error)); }
        },
      });
      member.ended = true;
      if ("receipt" in result && result.receipt) member.receipt = result.receipt;
      if (member.lost) return;
      if ("error" in result) memberEndedWithError(member, result.error, result.outcome === "lost" || result.outcome === "unknown");
      else {
        try { member.frames.finish(); }
        catch (error) { return fail(member, errorMessage(error)); }
        if (phase === "starting" || phase === "running") fail(member, "guest job ended before the span closed");
        else if (member.outstanding) fail(member, "guest job ended with outstanding processes");
      }
    } catch (error) {
      member.ended = true;
      memberEndedWithError(member, errorMessage(error));
    }
  });

  const ended = Promise.all(jobs).then(() => {});
  const startup = (waiting = options.signal) => untilAbort(() => Promise.race([ready.promise, failing.promise]), waiting);

  async function run(command: SpanCommand, io: SpanRunIo = {}): Promise<SpanRun> {
    if (closing) throw new Error("The span is closed");
    const { path, argv, env, cwd } = command;
    let spawn: SpanSpawn;
    // Dispatch the same owned snapshot we validated, without reading caller arrays again after a wait.
    try {
      const frame = parseSpanControl(Buffer.from(JSON.stringify({ t: "spawn", id: randomUUID(), path, argv, env, cwd,
        stdin: io.input ? "stream" : "null-device", supervise: true } satisfies SpanSpawn)));
      if (frame.t !== "spawn") throw new TypeError("Expected a span spawn");
      spawn = frame;
    } catch (error) {
      throw new TypeError(`Invalid span command: ${errorMessage(error)}`);
    }
    const root: Root = { id: spawn.id, io, input: new AbortController(), inputCredit: Promise.withResolvers<void>(),
      output: { 1: Promise.resolve(), 2: Promise.resolve() }, records: [], exit: Promise.withResolvers<SpanStatus>(),
      running: new Set(), usedMembers: new Set(), stopped: Promise.withResolvers<void>(), quiet: Promise.withResolvers<void>() };
    pending.add(root);
    const previous = io.background ? Promise.resolve() : turn;
    const done = io.background ? undefined : Promise.withResolvers<void>();
    if (done) turn = done.promise;
    let unlisten: (() => void) | undefined;
    const abort = () => kill(root, io.signal!.reason);
    try {
      unlisten = io.listenForSignals?.(number => {
        const process = processes.get(root.id);
        if (phase === "starting") fail(undefined, `Span interrupted by signal ${number} during startup`);
        else if (phase === "running" && process?.state === "running") {
          void send(origin, { t: "signal", id: root.id, signal: number }).catch(error => {
            if (!root.input.signal.aborted) fail(origin, errorMessage(error));
          });
        } else return false;
        return true;
      });
      const waiting = io.signal ? AbortSignal.any([options.signal, io.signal]) : options.signal;
      await untilAbort(() => previous, waiting);
      await startup(waiting);
      if (phase !== "running") return { exit: await failure!, records: [] };
      io.onDispatch?.();
      active.set(root.id, root);
      const started = start(spawn, origin, root);
      io.signal?.addEventListener("abort", abort, { once: true });
      if (io.signal?.aborted) abort();
      void (async () => {
        await started;
        if (!io.input) return;
        const process = processes.get(root.id)!;
        const input = AbortSignal.any([signal, root.input.signal]);
        const source = io.input?.(input)[Symbol.asyncIterator]();
        if (source) {
          // A source stalled in next() is told to stop when the command ends, is killed or loses its span.
          const stop = () => void (async () => source.return?.())().catch(() => {});
          input.addEventListener("abort", stop, { once: true });
          if (input.aborted) stop();
          const writes = new Set<Promise<void>>();
          function queueInput(data: Uint8Array) {
            // The iterator can reuse its chunk when next() is called.
            const queued = send(origin, { t: "in", id: root.id, data: Buffer.from(data) }).then(
              () => { writes.delete(queued); },
              error => {
                writes.delete(queued);
                if (!input.aborted) fail(origin, errorMessage(error));
              },
            );
            writes.add(queued);
          }
          for (let step; !(step = await untilAbort(() => source.next(), input)).done;) {
            const bytes = step.value;
            let at = 0;
            while (at < bytes.byteLength && process.state === "running" && phase === "running") {
              const take = Math.min(bytes.byteLength - at, spanDataBytes, process.streams!.available[0]);
              consume(process, 0, take);
              queueInput(bytes.subarray(at, at + take));
              at += take;
              if (writes.size >= 32) await untilAbort(() => Promise.race(writes), input);
              if (process.streams!.available[0] === 0) await untilAbort(() => root.inputCredit.promise, input);
            }
            if (process.state !== "running" || phase !== "running") return;
          }
          input.removeEventListener("abort", stop);
        }
        if (process.state === "running" && phase === "running") await send(origin, { t: "in-end", id: root.id });
      })().catch(error => { if (!root.input.signal.aborted) fail(origin, errorMessage(error)); });
      const delivered = root.exit.promise.then(() => Promise.all([root.output[1], root.output[2]]));
      await untilAbort(() => Promise.race([delivered, root.stopped.promise, failing.promise]), options.signal);
      if (root.killed) {
        // Nothing the command placed is left running when its run settles.
        await untilAbort(() => root.quiet.promise, options.signal);
        throw root.killed.reason;
      }
      return { exit: failure ? await failure : await root.exit.promise, records: root.records };
    } finally {
      try {
        io.signal?.removeEventListener("abort", abort);
        unlisten?.();
      } finally {
        root.input.abort();
        pending.delete(root);
        // The result is what the command had when it settled. A process it left running reports only to the span.
        for (const id of root.running) delete processes.get(id)!.root;
        active.delete(root.id);
        // A command aborted while queued hands on its turn only when the command before it has ended.
        if (done) void previous.then(done.resolve);
        if (closing && !pending.size) drain();
      }
    }
  }

  async function close(): Promise<SpanReport> {
    closing = true;
    try {
      if (!pending.size) {
        await startup();
        drain();
      }
      try {
        await untilAbort(async () => {
          await Promise.all(jobs);
          await draining;
        }, signal);
      } catch (error) {
        options.signal.throwIfAborted();
        if (!failure) throw error;
        await Promise.all(jobs);
      }
      const failed = failure && await failure;
      return { ...(failed && "error" in failed && { error: failed.error }), records, members: [...members.values()].map(member => {
        const used = records.filter(record => record.provider.id === member.provider.id);
        const receipt = member.receipt;
        const backend = member.receipt?.backend ?? member.backend;
        return { provider: member.provider, ...(member.hello && { member: member.hello.member, onlineCpus: member.hello.cpus }),
          ...(backend && { backend }), ...(receipt?.network !== undefined && { network: receipt.network }),
          ...(receipt?.root && { root: receipt.root }),
          ...(receipt?.filesystem !== undefined && { filesystem: receipt.filesystem }),
          ...(member.warning && { warning: member.warning }), processes: used.length,
          cpuMs: used.reduce((total, record) => total + (record.userMs ?? 0) + (record.systemMs ?? 0), 0),
          transfers: member.receipt?.transfers ?? [], ...(member.receipt?.mounts && { mounts: member.receipt.mounts }), timings: {
            ...(member.admissionMs !== undefined && { admissionMs: member.admissionMs }),
            ...(member.bootedMs !== undefined && { bootedMs: member.bootedMs }),
            ...(member.helloAt !== undefined && member.deliveryAt !== undefined && { agentDeliveryMs: member.helloAt - member.deliveryAt }),
            ...(member.receipt && { guest: member.receipt.timings }),
          } };
      }) };
    } finally {
      stopTimers();
      for (const root of pending) root.input.abort();
    }
  }

  async function started() {
    await startup();
    if (failure) {
      const failed = await failure;
      return { error: "error" in failed ? failed.error : "The span failed" };
    }
    return [...members.values()].map(({ provider, hello }) => {
      const { t: _, ...rest } = hello!;
      return { provider, ...rest };
    });
  }

  return { ready: started, run, close, ended: () => ended };
}
