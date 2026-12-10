import { randomUUID } from "node:crypto";
import { parseSpanFrame, spanDataBytes, spanDataSize, spanFrameBytes, spanWindowBytes } from "@fabric/contract/span";
import type { SpanFrame, SpanHello, SpanSpawn, SpanStatus, SpanUsage } from "@fabric/contract/span";
import type { GuestReceipt, ProviderId } from "@fabric/contract";
import type { PeerJobWriter } from "@fabric/contract/peer";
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
  processes: number;
  cpuMs: number | null;
  transfers: GuestReceipt["transfers"];
  warning?: string;
  timings: {
    admissionMs?: number;
    bootedMs?: number;
    agentDeliveryMs?: number;
    guest?: GuestReceipt["timings"];
  };
}

export interface SpanResult {
  exit: SpanStatus;
  records: SpanProcessRecord[];
  members: SpanMemberReceipt[];
}

type Phase = "starting" | "running" | "draining" | "failed";

interface Member {
  provider: SpanProvider;
  hello?: SpanHello;
  outstanding: number;
  writer?: PeerJobWriter;
  sending: Promise<void>;
  pendingLine: Buffer;
  pendingBytes: number;
  receipt?: GuestReceipt;
  backend?: GuestReceipt["backend"];
  ended: boolean;
  admissionMs?: number;
  bootedMs?: number;
  deliveryAt?: number;
  helloAt?: number;
  warning?: string;
}

interface Process {
  origin: Member;
  target: Member;
  argv0: string;
  label?: string;
  start: number;
  state: "running" | "exited";
  available: [number, number, number];
  closed: [boolean, boolean, boolean];
  usage?: SpanUsage;
}

export type SpanSubmit = (provider: SpanProvider, io: {
  signal: AbortSignal;
  admitted(): void;
  booted(backend: GuestReceipt["backend"]): void;
  onStdin(writer: PeerJobWriter): void;
  stdout(bytes: Buffer): Promise<void>;
  stderr(bytes: Buffer): Promise<void>;
}) => Promise<{ receipt: GuestReceipt } | { error: string }>;

export interface SpanOptions {
  providers: readonly SpanProvider[];
  origin: ProviderId;
  agent: (provider: SpanProvider) => Uint8Array;
  command: Pick<SpanSpawn, "path" | "argv" | "env" | "cwd">;
  submit: SpanSubmit;
  signal: AbortSignal;
  startupMs: number;
  input?: (signal: AbortSignal) => AsyncIterable<Uint8Array>;
  processLabel?: (env: readonly string[]) => string | undefined;
  output?: (fd: 1 | 2, bytes: Buffer) => boolean | void | Promise<boolean | void>;
  diagnostic?: (provider: SpanProvider, bytes: Buffer) => void | Promise<void>;
  listenForSignals?: (send: (signal: number) => boolean) => () => void;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const now = () => performance.timeOrigin + performance.now();
const label = (member: Member) => `member ${member.hello?.member ?? member.provider.name} on provider ${member.provider.name} (${member.provider.id})`;

export async function runSpan(options: SpanOptions): Promise<SpanResult> {
  const { providers, agent, submit, input, output, diagnostic } = options;
  const cancelled = new AbortController();
  const stopInput = new AbortController();
  const signal = AbortSignal.any([options.signal, cancelled.signal]);
  signal.throwIfAborted();
  const members = new Map(providers.map((provider): [ProviderId, Member] =>
    [provider.id, { provider, outstanding: 0, pendingLine: Buffer.alloc(0), pendingBytes: 0, sending: Promise.resolve(), ended: false }]));
  const selectedOrigin = members.get(options.origin);
  if (!selectedOrigin || members.size !== providers.length) throw new Error("Span needs distinct providers and an origin among them");
  const origin = selectedOrigin;
  const processes = new Map<string, Process>();
  const records: SpanProcessRecord[] = [];
  const rootId = randomUUID();
  const inputSignal = AbortSignal.any([signal, stopInput.signal]);
  let rootInputCredit = Promise.withResolvers<void>();
  const rootOutput = { 1: Promise.resolve(), 2: Promise.resolve() };
  let rootExit: SpanStatus | undefined;
  let failure: Promise<SpanStatus> | undefined;
  let draining: Promise<void> | undefined;
  let phase: Phase = "starting";
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const startupTimer = setTimeout(() => {
    const waiting = [...members.values()].filter(member => !member.hello).map(label).join(", ");
    fail(undefined, `Span timed out waiting for ${waiting} to send hello`);
  }, options.startupMs);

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
    return write(member, writer => {
      const encoded = Buffer.from(JSON.stringify(frame) + "\n");
      if (encoded.length > spanFrameBytes) throw new Error("Span frame exceeds 4194304 bytes including newline");
      return writer.write(encoded);
    });
  }

  function relay(member: Member, frame: SpanFrame) {
    void send(member, frame).catch(error => { if (phase !== "draining") fail(member, message(error)); });
  }

  function start(frame: SpanSpawn, from: Member, target: Member) {
    const label = options.processLabel?.(frame.env);
    processes.set(frame.id, { ...(label !== undefined && { label }), origin: from, target, argv0: frame.argv[0]!, start: now(), state: "running",
      available: [spanWindowBytes, spanWindowBytes, spanWindowBytes], closed: [false, false, false] });
    target.outstanding++;
    return send(target, frame);
  }

  function consume(process: Process, fd: 0 | 1 | 2, bytes: number) {
    if (bytes > process.available[fd]) throw new Error(`Stream ${fd} exceeded its span credit`);
    process.available[fd] -= bytes;
  }

  function grant(process: Process, fd: 0 | 1 | 2, bytes: number) {
    if (bytes > spanWindowBytes - process.available[fd]) throw new Error(`Stream ${fd} returned unused span credit`);
    process.available[fd] += bytes;
  }

  function writeRootOutput(process: Process, fd: 1 | 2, data: string, size: number) {
    rootOutput[fd] = rootOutput[fd].then(async () => {
      if (signal.aborted || process.closed[fd]) return;
      const open = await output?.(fd, Buffer.from(data, "base64"));
      if (process.state === "exited" || phase !== "running") return;
      if (open === false) {
        process.closed[fd] = true;
        relay(origin, { t: "closed", id: rootId, fd });
      } else {
        grant(process, fd, size);
        relay(origin, { t: "credit", id: rootId, fd, bytes: size });
      }
    }).catch(error => fail(origin, message(error)));
  }

  function end(id: string, process: Process, exit: SpanStatus) {
    process.state = "exited";
    process.target.outstanding--;
    records.push({ id, member: process.target.hello?.member ?? process.target.provider.name, provider: process.target.provider,
      argv0: process.argv0, ...(process.label !== undefined && { label: process.label }), start: process.start, end: now(), userMs: process.usage?.userMs ?? null,
      systemMs: process.usage?.systemMs ?? null, maxRssKiB: process.usage?.maxRssKiB ?? null, exit });
  }

  function fail(member: Member | undefined, detail: string) {
    if (phase === "failed" || signal.aborted) return;
    phase = "failed";
    stopInput.abort();
    const error = member ? `Span ${label(member)}: ${detail}` : detail;
    const notices: Promise<void>[] = [];
    for (const [id, process] of processes) {
      if (process.state !== "running" || process.target !== member) continue;
      const exit = { error };
      end(id, process, exit);
      if (process.origin !== member && !process.origin.ended) {
        // A dispatch without an exit may already have run. Only a member can confirm it could not start.
        notices.push(send(process.origin, { t: "exit", id, signal: 9 }));
      }
    }
    // Give the origin a chance to unblock its stubs before cancelling their guest.
    failure = (async () => {
      if (notices.length) {
        await untilAbort(() => Promise.all(notices), AbortSignal.any([signal, AbortSignal.timeout(1000)])).catch(() => {});
      }
      cancelled.abort(new Error(error));
      for (const [id, process] of processes) if (process.state === "running") end(id, process, { error });
      return { error };
    })();
  }

  function memberEndedWithError(member: Member, detail: string) {
    if (phase !== "draining") return fail(member, detail);
    const error = `Span ${label(member)}: ${detail}`;
    member.warning = error;
    for (const [id, process] of processes) {
      if (process.state === "running" && process.target === member) end(id, process, { error });
    }
  }

  function deliver(member: Member, frame: SpanFrame) {
    if (phase === "failed") return;
    if (!member.hello) {
      if (frame.t !== "hello") throw new Error("expected hello first");
      member.hello = frame;
      member.helloAt = now();
      if ([...members.values()].some(peer => !peer.hello)) return;
      clearTimeout(startupTimer);
      phase = "running";
      const remote = [...members.values()].reduce((total, peer) => total + (peer === origin ? 0 : peer.hello!.cpus), 0);
      // Dispatch outside the hello callback so its peer can acknowledge the event immediately.
      void (async () => {
        await send(origin, { t: "capacity", remote });
        if (phase !== "running") return;
        await start({ t: "spawn", id: rootId, ...options.command, supervise: true }, origin, origin);
        if (phase !== "running") return;
        const root = processes.get(rootId)!;
        for await (const bytes of input?.(inputSignal) ?? []) {
          let at = 0;
          while (at < bytes.byteLength && phase === "running") {
            const take = Math.min(bytes.byteLength - at, spanDataBytes, root.available[0]);
            consume(root, 0, take);
            await send(origin, { t: "in", id: rootId, data: Buffer.from(bytes.subarray(at, at + take)).toString("base64") });
            at += take;
            if (root.available[0] === 0) await untilAbort(() => rootInputCredit.promise, inputSignal);
          }
          if (phase !== "running") return;
        }
        if (phase === "running") await send(origin, { t: "in-end", id: rootId });
      })().catch(error => { if (!stopInput.signal.aborted) fail(origin, message(error)); });
      return;
    }
    if (frame.t === "hello" || frame.t === "capacity" || phase === "starting") throw new Error(`unexpected ${frame.t}`);
    if (frame.t === "spawn") {
      if (member !== origin || frame.supervise || processes.has(frame.id)) throw new Error("unexpected spawn");
      if (phase === "draining") return;
      // The member with the most free vCPUs takes the process. A burst may take a member past its vCPUs; its kernel shares them.
      let target: Member | undefined;
      const free = (peer: Member) => peer.hello!.cpus - peer.outstanding;
      for (const peer of members.values()) {
        if (peer !== origin && (!target || free(peer) > free(target))) target = peer;
      }
      if (!target) throw new Error("spawn without another member");
      void start(frame, member, target).catch(error => { if (phase !== "draining") fail(target, message(error)); });
      return;
    }

    if (phase === "draining" && member === origin &&
        (frame.t === "in" || frame.t === "in-end" || frame.t === "signal" || frame.t === "credit" || frame.t === "closed")) return;
    const process = processes.get(frame.id);
    if (!process) throw new Error(`unknown process ${frame.id}`);
    if (frame.t === "closed" || frame.t === "credit") {
      const { fd } = frame;
      if (process.state === "exited" || phase === "draining") return;
      if (fd === 0 ? member !== process.target : member !== process.origin || frame.id === rootId) {
        throw new Error(`unexpected ${frame.t} for process ${frame.id}`);
      }
      if (frame.t === "closed") {
        if (process.closed[fd]) return;
        process.closed[fd] = true;
        relay(process.target, frame);
      } else if (!process.closed[fd]) {
        grant(process, fd, frame.bytes);
        if (frame.id !== rootId) relay(fd === 0 ? process.origin : process.target, frame);
        else {
          rootInputCredit.resolve();
          rootInputCredit = Promise.withResolvers<void>();
        }
      }
      return;
    }
    if (frame.t === "in" || frame.t === "in-end" || frame.t === "signal") {
      if (member !== process.origin || frame.id === rootId) throw new Error(`unexpected ${frame.t} for process ${frame.id}`);
      // A stub can send its last input before the peer's exit gets back to it.
      if (process.state === "running" && phase === "running") {
        if (frame.t === "in") {
          const size = spanDataSize(frame.data);
          if (size === 0) return;
          consume(process, 0, size);
        }
        relay(process.target, frame);
      }
      return;
    }
    if (member !== process.target || process.state !== "running") throw new Error(`unexpected ${frame.t} for process ${frame.id}`);
    if (frame.t === "stats") {
      if (process.usage) throw new Error(`duplicate stats for process ${frame.id}`);
      process.usage = frame;
      if (frame.id !== rootId && phase === "running") relay(process.origin, frame);
      return;
    }
    if (frame.t === "out") {
      const size = spanDataSize(frame.data);
      if (size === 0 || phase === "draining") return;
      consume(process, frame.fd, size);
      if (process.closed[frame.fd]) return;
      if (frame.id === rootId) writeRootOutput(process, frame.fd, frame.data, size);
      else relay(process.origin, frame);
      return;
    }
    const exit = "status" in frame ? { status: frame.status } : "signal" in frame ? { signal: frame.signal } : { error: frame.error };
    if (!("error" in exit) && !process.usage) throw new Error(`missing stats for process ${frame.id}`);
    end(frame.id, process, exit);
    if (frame.id === rootId) {
      phase = "draining";
      rootExit = exit;
      stopInput.abort();
      drainTimer = setTimeout(() => fail(undefined, "Span members did not stop after the root exited"), 60_000);
      // A member can close stdin while stopping. Its job outcome reports why it stopped.
      draining = Promise.allSettled([...members.values()].map(peer => write(peer, writer => writer.end()))).then(() => {});
    } else if (phase === "running") {
      relay(process.origin, frame);
    }
  }

  const unlisten = options.listenForSignals?.(number => {
    if (phase === "starting") fail(undefined, `Span interrupted by signal ${number} during startup`);
    else if (phase === "running" && processes.has(rootId)) {
      void send(origin, { t: "signal", id: rootId, signal: number }).catch(error => {
        if (!stopInput.signal.aborted) fail(origin, message(error));
      });
    } else return false;
    return true;
  });
  const jobs = [...members.values()].map(async member => {
    try {
      const submittedAt = now();
      const result = await submit(member.provider, {
        signal,
        admitted() { member.admissionMs = now() - submittedAt; },
        booted(backend) { member.backend = backend; member.bootedMs = now() - submittedAt; },
        onStdin(writer) {
          if (member.writer) return fail(member, "duplicate input stream");
          member.writer = writer;
          void write(member, stream => {
            member.deliveryAt = now();
            return stream.write(agent(member.provider));
          }).catch(error => fail(member, message(error)));
        },
        async stdout(bytes) {
          try {
            let at = 0;
            while (at < bytes.length) {
              const lf = bytes.indexOf(10, at);
              const part = bytes.subarray(at, lf === -1 ? bytes.length : lf);
              if (lf !== -1 && member.pendingBytes === 0) {
                deliver(member, parseSpanFrame(part));
              } else {
                const size = member.pendingBytes + part.length;
                if (size >= spanFrameBytes) throw new Error("Span frame exceeds 4194304 bytes including newline");
                if (size > member.pendingLine.length) {
                  const buffer = Buffer.allocUnsafe(Math.min(spanFrameBytes - 1, Math.max(size, member.pendingLine.length * 2)));
                  member.pendingLine.copy(buffer, 0, 0, member.pendingBytes);
                  member.pendingLine = buffer;
                }
                part.copy(member.pendingLine, member.pendingBytes);
                member.pendingBytes = size;
                if (lf !== -1) {
                  deliver(member, parseSpanFrame(member.pendingLine.subarray(0, size)));
                  member.pendingBytes = 0;
                  member.pendingLine = Buffer.alloc(0);
                }
              }
              if (lf === -1 || signal.aborted) break;
              at = lf + 1;
            }
          } catch (error) { fail(member, message(error)); }
        },
        async stderr(bytes) {
          try { await diagnostic?.(member.provider, bytes); }
          catch (error) { fail(member, message(error)); }
        },
      });
      member.ended = true;
      if ("receipt" in result) member.receipt = result.receipt;
      if ("error" in result) memberEndedWithError(member, result.error);
      else if (phase === "starting" || phase === "running") fail(member, "guest job ended before the root process exited");
      else if (member.pendingBytes) fail(member, "guest job ended mid-frame");
      else if (member.outstanding) fail(member, "guest job ended with outstanding processes");
    } catch (error) {
      member.ended = true;
      memberEndedWithError(member, message(error));
    }
  });
  try {
    try {
      await untilAbort(async () => {
        await Promise.all(jobs);
        await draining;
        await Promise.all(Object.values(rootOutput));
      }, signal);
    } catch (error) {
      options.signal.throwIfAborted();
      if (!failure) throw error;
      await Promise.all(jobs);
    }
    const exit = await failure ?? rootExit;
    if (!exit) throw new Error("Span ended without a root exit");
    return { exit, records, members: [...members.values()].map(member => {
      const used = records.filter(record => record.provider.id === member.provider.id);
      const backend = member.receipt?.backend ?? member.backend;
      return { provider: member.provider, ...(member.hello && { member: member.hello.member, onlineCpus: member.hello.cpus }),
        ...(backend && { backend }), ...(member.warning && { warning: member.warning }), processes: used.length,
        cpuMs: used.reduce((total, record) => total + (record.userMs ?? 0) + (record.systemMs ?? 0), 0),
        transfers: member.receipt?.transfers ?? [], timings: {
          ...(member.admissionMs !== undefined && { admissionMs: member.admissionMs }),
          ...(member.bootedMs !== undefined && { bootedMs: member.bootedMs }),
          ...(member.helloAt !== undefined && member.deliveryAt !== undefined && { agentDeliveryMs: member.helloAt - member.deliveryAt }),
          ...(member.receipt && { guest: member.receipt.timings }),
        } };
    }) };
  } finally {
    clearTimeout(startupTimer);
    clearTimeout(drainTimer);
    stopInput.abort();
    unlisten?.();
  }
}
