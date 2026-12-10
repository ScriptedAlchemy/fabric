import { randomUUID } from "node:crypto";
import { parseSpanFrame } from "@fabric/contract/span";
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
  cpuMs: number;
  transfers: GuestReceipt["transfers"];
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
  pendingLine: Buffer[];
  receipt?: GuestReceipt;
  backend?: GuestReceipt["backend"];
  ended: boolean;
}

interface Process {
  origin: Member;
  target: Member;
  argv0: string;
  start: number;
  state: "running" | "exited";
  usage?: SpanUsage;
}

export type SpanSubmit = (provider: SpanProvider, io: {
  signal: AbortSignal;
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
  supervise?: false;
  submit: SpanSubmit;
  signal: AbortSignal;
  startupMs: number;
  input?: (signal: AbortSignal) => AsyncIterable<Uint8Array>;
  output?: (fd: 1 | 2, bytes: Buffer) => void | Promise<void>;
  diagnostic?: (provider: SpanProvider, bytes: Buffer) => void | Promise<void>;
  listenForSignals?: (send: (signal: number) => void) => () => void;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const now = () => performance.timeOrigin + performance.now();
const label = (member: Member) => `member ${member.hello?.member ?? member.provider.name} on provider ${member.provider.name} (${member.provider.id})`;
const maxInput = 32 * 1024;

export async function runSpan(options: SpanOptions): Promise<SpanResult> {
  const { providers, agent, submit, input, output, diagnostic } = options;
  const cancelled = new AbortController();
  const stopInput = new AbortController();
  const signal = AbortSignal.any([options.signal, cancelled.signal]);
  signal.throwIfAborted();
  const members = new Map(providers.map((provider): [ProviderId, Member] =>
    [provider.id, { provider, outstanding: 0, pendingLine: [], sending: Promise.resolve(), ended: false }]));
  const selectedOrigin = members.get(options.origin);
  if (!selectedOrigin || members.size !== providers.length) throw new Error("Span needs distinct providers and an origin among them");
  const origin = selectedOrigin;
  const processes = new Map<string, Process>();
  const records: SpanProcessRecord[] = [];
  const rootId = randomUUID();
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
    return write(member, writer => writer.write(Buffer.from(JSON.stringify(frame) + "\n")));
  }

  function start(frame: SpanSpawn, from: Member, target: Member) {
    processes.set(frame.id, { origin: from, target, argv0: frame.argv[0]!, start: now(), state: "running" });
    target.outstanding++;
    return send(target, frame);
  }

  function end(id: string, process: Process, exit: SpanStatus) {
    process.state = "exited";
    process.target.outstanding--;
    records.push({ id, member: process.target.hello?.member ?? process.target.provider.name, provider: process.target.provider,
      argv0: process.argv0, start: process.start, end: now(), userMs: process.usage?.userMs ?? null,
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
      if (process.origin !== member && !process.origin.ended) notices.push(send(process.origin, { t: "exit", id, ...exit }));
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

  async function deliver(member: Member, frame: SpanFrame) {
    if (phase === "failed") return;
    if (!member.hello) {
      if (frame.t !== "hello") throw new Error("expected hello first");
      member.hello = frame;
      if ([...members.values()].some(peer => !peer.hello)) return;
      clearTimeout(startupTimer);
      phase = "running";
      const remote = [...members.values()].reduce((total, peer) => total + (peer === origin ? 0 : peer.hello!.cpus), 0);
      // Dispatch outside the hello callback so its peer can acknowledge the event immediately.
      void (async () => {
        await send(origin, { t: "capacity", remote });
        if (phase !== "running") return;
        await start({ t: "spawn", id: rootId, ...options.command, ...(options.supervise !== false && { supervise: true }) }, origin, origin);
        if (phase !== "running") return;
        for await (const bytes of input?.(AbortSignal.any([signal, stopInput.signal])) ?? []) {
          for (let at = 0; at < bytes.byteLength && phase === "running"; at += maxInput) {
            await send(origin, { t: "in", id: rootId, data: Buffer.from(bytes.subarray(at, at + maxInput)).toString("base64") });
          }
          if (phase !== "running") return;
        }
        if (phase === "running") await send(origin, { t: "in-end", id: rootId });
      })().catch(error => { if (!stopInput.signal.aborted) fail(origin, message(error)); });
      return;
    }
    if (frame.t === "hello" || frame.t === "capacity" || phase === "starting") throw new Error(`unexpected ${frame.t}`);
    if (frame.t === "spawn") {
      if (member !== origin || frame.supervise || phase !== "running" || processes.has(frame.id)) throw new Error("unexpected spawn");
      // The member with the most free vCPUs takes the process. A burst may take a member past its vCPUs; its kernel shares them.
      let target: Member | undefined;
      const free = (peer: Member) => peer.hello!.cpus - peer.outstanding;
      for (const peer of members.values()) {
        if (peer !== origin && (!target || free(peer) > free(target))) target = peer;
      }
      if (!target) throw new Error("spawn without another member");
      await start(frame, member, target).catch(error => fail(target, message(error)));
      return;
    }

    const process = processes.get(frame.id);
    if (!process) throw new Error(`unknown process ${frame.id}`);
    if (frame.t === "in" || frame.t === "in-end" || frame.t === "signal") {
      if (member !== process.origin || frame.id === rootId) throw new Error(`unexpected ${frame.t} for process ${frame.id}`);
      // A stub can send its last input before the peer's exit gets back to it.
      if (process.state === "running" && phase === "running") await send(process.target, frame).catch(error => fail(process.target, message(error)));
      return;
    }
    if (member !== process.target || process.state !== "running") throw new Error(`unexpected ${frame.t} for process ${frame.id}`);
    if (frame.t === "stats") {
      if (process.usage) throw new Error(`duplicate stats for process ${frame.id}`);
      process.usage = frame;
      if (frame.id !== rootId && phase === "running") await send(process.origin, frame).catch(error => fail(process.origin, message(error)));
      return;
    }
    if (frame.t === "out") {
      if (frame.id === rootId) await output?.(frame.fd, Buffer.from(frame.data, "base64"));
      else if (phase === "running") await send(process.origin, frame).catch(error => fail(process.origin, message(error)));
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
      draining = Promise.all([...members.values()].map(async peer => {
        try { await write(peer, writer => writer.end()); }
        catch (error) { if (!peer.receipt) fail(peer, message(error)); }
      })).then(() => {});
    } else if (phase === "running") {
      await send(process.origin, frame).catch(error => fail(process.origin, message(error)));
    }
  }

  const unlisten = options.listenForSignals?.(number => {
    if (phase === "starting") fail(undefined, `Span interrupted by signal ${number} during startup`);
    else if (phase === "running" && processes.has(rootId)) {
      void send(origin, { t: "signal", id: rootId, signal: number }).catch(error => {
        if (!stopInput.signal.aborted) fail(origin, message(error));
      });
    }
  });
  const jobs = [...members.values()].map(async member => {
    try {
      const result = await submit(member.provider, {
        signal,
        booted(backend) { member.backend = backend; },
        onStdin(writer) {
          if (member.writer) return fail(member, "duplicate input stream");
          member.writer = writer;
          void write(member, stream => stream.write(agent(member.provider))).catch(error => fail(member, message(error)));
        },
        async stdout(bytes) {
          try {
            let at = 0;
            for (let lf = bytes.indexOf(10); lf !== -1; lf = bytes.indexOf(10, at)) {
              member.pendingLine.push(bytes.subarray(at, lf));
              const line = Buffer.concat(member.pendingLine);
              member.pendingLine = [];
              at = lf + 1;
              await deliver(member, parseSpanFrame(line));
            }
            if (at < bytes.length) member.pendingLine.push(bytes.subarray(at));
          } catch (error) { fail(member, message(error)); }
        },
        async stderr(bytes) {
          try { await diagnostic?.(member.provider, bytes); }
          catch (error) { fail(member, message(error)); }
        },
      });
      member.ended = true;
      if ("receipt" in result) member.receipt = result.receipt;
      if ("error" in result) fail(member, result.error);
      else if (phase === "starting" || phase === "running") fail(member, "guest job ended before the root process exited");
      else if (member.pendingLine.length) fail(member, "guest job ended mid-frame");
      else if (member.outstanding) fail(member, "guest job ended with outstanding processes");
    } catch (error) {
      member.ended = true;
      fail(member, message(error));
    }
  });
  try {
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
    const exit = await failure ?? rootExit;
    if (!exit) throw new Error("Span ended without a root exit");
    return { exit, records, members: [...members.values()].map(member => {
      const used = records.filter(record => record.provider.id === member.provider.id);
      const backend = member.receipt?.backend ?? member.backend;
      return { provider: member.provider, ...(member.hello && { member: member.hello.member, onlineCpus: member.hello.cpus }),
        ...(backend && { backend }), processes: used.length,
        cpuMs: used.reduce((total, record) => total + (record.userMs ?? 0) + (record.systemMs ?? 0), 0),
        transfers: member.receipt?.transfers ?? [] };
    }) };
  } finally {
    clearTimeout(startupTimer);
    clearTimeout(drainTimer);
    stopInput.abort();
    unlisten?.();
  }
}
