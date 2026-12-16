// One local command lifecycle: boot, observe Linux, execute, report and stop.
import { guestProbe, kernelCpuLimit, parseGuestProbe } from "./kernel-info.ts";
import { abortable } from "./abort.ts";
import { captureOutput } from "@fabric/contract";
import type { GuestNetwork } from "@fabric/contract";
import { jobInputError, jobInputWriter, jobInputWindowBytes } from "@fabric/contract/peer";
import type { PeerJobWriter } from "@fabric/contract/peer";

import type { ExecOptions, ExecResult, KernelSource, PipeOptions, Subprocess } from "unkernel";
import { guestNetworkOptions } from "./boot-options.ts";
import type { BootOptions } from "./boot-options.ts";

export interface GuestRunOptions {
  cpus?: number | undefined;
  onlineCpus?: number | undefined;
  memoryMiB?: number | undefined;
  kernel?: KernelSource | undefined;
  network?: GuestNetwork;
  input?: string | Uint8Array | undefined;
  onStdin?: (writer: PeerJobWriter) => void;
  env?: Record<string, string> | undefined;
  cwd?: string | undefined;
  user?: string | number | undefined;
  signal?: AbortSignal | undefined;
  onEvent?: (event: GuestEvent) => unknown;
}

/** Progress from a local run: `boot`, `exec`, `stop` and the native VM's phases. */
export interface GuestEvent {
  type: string;
  [field: string]: unknown;
}

export interface LocalPlacement {
  mode: "local";
  memoryMiB: number | undefined;
  hosts: { name: string; role: "local"; cpus: [number, number] }[];
  guest: {
    requestedCpus: number | "available";
    requestedOnlineCpus?: number;
    online?: string | undefined;
    onlineCpus?: number | undefined;
    present?: string | undefined;
    presentCpus?: number;
    reservedCpus?: number | undefined;
    kernelCpuLimit?: number | undefined;
    memoryMiB: number | undefined;
    linuxMemTotalMiB?: number | undefined;
    reservedMiB?: number;
    limitedBy?: string;
  };
}

export interface RunTiming {
  bootMs: number | undefined;
  execMs: number;
  stopMs: number;
  totalMs: number;
}

export interface GuestRunOutcome {
  command: string;
  args: readonly string[];
  exitCode: number | null;
  signal: number | null;
  stdout: string;
  stderr: string;
  truncated: { stdout: boolean; stderr: boolean };
  placement: LocalPlacement;
  timing: RunTiming;
}

type TextExecOptions = Omit<ExecOptions, "encoding">;

interface PipedGuest {
  spawn(file: string, args: readonly string[], options: PipeOptions): Promise<Pick<Subprocess, "stdin" | "stdout" | "stderr" | "ended" | "close">>;
}

interface RunGuest extends PipedGuest {
  memoryMiB?: number;
  stats?(): { cpus?: number };
  exec(file: string, args: readonly string[], options: TextExecOptions): Promise<ExecResult>;
  stop(): Promise<unknown>;
}

type OutputStream = "stdout" | "stderr";

export async function execPiped(vm: PipedGuest, file: string, args: readonly string[], {
  signal, input, onStdin, onOutput, ...options
}: Omit<PipeOptions, "pty" | "signal"> & {
  signal?: AbortSignal | undefined;
  input?: string | Uint8Array | undefined;
  onStdin?: ((writer: PeerJobWriter) => void) | undefined;
  onOutput(stream: OutputStream, data: Uint8Array): unknown;
}) {
  if (input !== undefined && onStdin) throw new TypeError("Choose one-shot or streaming stdin");
  const pipes = { ...options, ...(signal && { signal }), pty: false as const, outputBackpressure: true };
  const child = await vm.spawn(file, args, pipes).catch(error => { signal?.throwIfAborted(); throw error; });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= child.close();
  const stop = () => { void close().catch(() => {}); };
  const outputLifetime = new AbortController();
  const outputSignal = signal ? AbortSignal.any([signal, outputLifetime.signal]) : outputLifetime.signal;
  let drains: Promise<void>[] = [];
  let feeding: Promise<void> | undefined, inputWriter: WritableStreamDefaultWriter<Uint8Array | string> | undefined;
  let closed = false, failed = false;
  signal?.addEventListener("abort", stop, { once: true });
  try {
    signal?.throwIfAborted();
    const sink = inputWriter = child.stdin.getWriter();
    const writer = jobInputWriter(outputSignal, jobInputWindowBytes, 1, async packet => {
      if (closed) throw jobInputError("JobStdinClosed");
      try {
        if ("data" in packet) {
          const bytes = packet.data;
          // kwtty frames larger writes eagerly. Give it one frame per iteration.
          for (let at = 0; at < bytes.byteLength; at += 4096) {
            await abortable(() => sink.write(bytes.subarray(at, at + 4096)), outputSignal);
          }
        } else {
          await abortable(() => sink.close(), outputSignal);
          closed = true;
        }
      } catch {
        closed = true;
        throw jobInputError("JobStdinClosed");
      }
    });
    if (onStdin) onStdin(writer);
    else feeding = (async () => {
      // Feed concurrently with output, and give commands EOF even when stdin was not requested.
      if (input !== undefined) await writer.write(typeof input === "string" ? new TextEncoder().encode(input) : input);
      await writer.end();
    })().catch(() => {}); // A command may exit after reading only part of its one-shot input.
    const capture = captureOutput();
    const drain = async (stream: OutputStream) => {
      const reader = child[stream].getReader();
      try {
        for (;;) {
          const { value, done } = await abortable(() => reader.read(), outputSignal);
          if (done) break;
          capture.append(stream, value);
          await abortable(() => onOutput(stream, value), outputSignal);
        }
      } finally { reader.releaseLock(); }
    };
    drains = [drain("stdout"), drain("stderr")];
    await Promise.all(drains);
    const result = await abortable(() => child.ended, signal);
    signal?.throwIfAborted();
    if (result.type !== "exit" && result.type !== "signal") throw new Error("The Wasm guest did not report an exit status");
    return { exitCode: result.type === "exit" ? result.code : null, signal: result.type === "signal" ? result.signal : null, ...capture.finish() };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    signal?.removeEventListener("abort", stop);
    // A failed pump must retire its sibling even when the caller has not aborted.
    closed = true;
    outputLifetime.abort(new Error("The Wasm command output is closing"));
    await Promise.allSettled([...drains, feeding]);
    inputWriter?.releaseLock();
    if (failed) await close().catch(() => {});
    else await close();
  }
}

interface PlacementOptions {
  hostName: string;
  cpus?: number | undefined;
  onlineCpus?: number | undefined;
  memoryMiB?: number | undefined;
  kernelCpuLimit?: number | undefined;
  guest?: ReturnType<typeof parseGuestProbe>;
}

const bundledCpuLimit = typeof __UNKERNEL_BUNDLED_CPU_LIMIT__ === "undefined" ? undefined : __UNKERNEL_BUNDLED_CPU_LIMIT__;

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("This operation was aborted", "AbortError");
}

/** What the guest observed on this machine, rather than what was requested. */
export function placement(vm: Pick<RunGuest, "memoryMiB" | "stats">, { hostName, cpus, onlineCpus, memoryMiB, kernelCpuLimit, guest }: PlacementOptions): LocalPlacement {
  memoryMiB = vm.memoryMiB ?? memoryMiB;
  const online = guest?.onlineCpus;
  const count = online ?? vm.stats?.()?.cpus ?? cpus ?? 1;
  return { mode: "local", memoryMiB,
    hosts: [{ name: hostName, role: "local", cpus: [0, count - 1] }],
    guest: { requestedCpus: cpus ?? "available", ...(onlineCpus !== undefined && { requestedOnlineCpus: onlineCpus }),
      online: guest?.online, onlineCpus: online,
      ...(guest?.presentCpus !== undefined && { present: guest.present, presentCpus: guest.presentCpus, reservedCpus: guest.reservedCpus }),
      kernelCpuLimit, memoryMiB, linuxMemTotalMiB: guest?.linuxMemTotalMiB,
      ...(guest?.linuxMemTotalMiB !== undefined && memoryMiB !== undefined && { reservedMiB: memoryMiB - guest.linuxMemTotalMiB }),
      ...(cpus !== undefined && online !== undefined && online < (onlineCpus ?? cpus) && {
        limitedBy: kernelCpuLimit !== undefined && kernelCpuLimit < cpus
          ? `this kernel brings up at most ${kernelCpuLimit} CPUs` : `Linux brought ${online} of ${cpus} CPUs online` }) } };
}

/** Boot one local guest for one command and stop it on every exit path. */
export async function runCommand(boot: (options: BootOptions) => Promise<RunGuest>, hostName: string, command: string,
  args: readonly string[] = [], options: GuestRunOptions = {}): Promise<GuestRunOutcome> {
  if (typeof command !== "string" || !command) throw new TypeError("run() needs a command");
  if (!Array.isArray(args) || !args.every(arg => typeof arg === "string")) throw new TypeError("run() arguments must be strings");
  const { cpus, onlineCpus, memoryMiB, kernel, input, onStdin, env, cwd, user, signal, network, onEvent = () => {} } = options;
  if (input !== undefined && onStdin) throw new TypeError("Choose one-shot or streaming stdin");
  signal?.throwIfAborted();
  if (Array.isArray(env)) throw new TypeError("run() needs environment variables as a record of strings");
  const networkOptions = guestNetworkOptions(network);
  const emit = (type: string, value: Record<string, unknown> = {}) => {
    try { void Promise.resolve(onEvent({ type, ...value })).catch(() => {}); } catch {}
  };
  const started = performance.now();
  const ms = (from: number) => Math.round(performance.now() - from);
  emit("boot", { cpus, memoryMiB });
  const vm = await boot({ kernel, cpus, memoryMiB, signal, ...networkOptions, ...(onlineCpus !== undefined && { onlineCpus }) });
  const bootMs = ms(started);
  let stopping: Promise<number> | undefined;
  const stop = () => stopping ??= (async () => {
    const from = performance.now();
    emit("stop");
    await vm.stop();
    return ms(from);
  })();
  const onAbort = () => { stop().catch(() => {}); };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const exec = async (file: string, list: readonly string[], options?: TextExecOptions) => {
      try { return await vm.exec(file, list, { ...options, ...(signal !== undefined && { signal }) }); }
      catch (error) { throw signal?.aborted ? abortReason(signal) : error; }
    };
    const cpuLimit = kernel === undefined ? bundledCpuLimit : kernelCpuLimit(kernel);
    const where = placement(vm, { hostName, cpus, onlineCpus, memoryMiB,
      guest: parseGuestProbe((await exec(...guestProbe)).stdout), kernelCpuLimit: cpuLimit });
    emit("booted", { bootMs, placement: where });
    signal?.throwIfAborted();
    emit("exec", { command, args });
    const execStarted = performance.now();
    const childOptions = {
      ...(env !== undefined && { env }),
      ...(cwd !== undefined && { cwd }), ...(user !== undefined && { user }),
    };
    const result = await execPiped(vm, command, args, { ...childOptions, signal, input, onStdin,
      onOutput: (stream, data) => onEvent({ type: "output", stream, data }) });
    const execMs = ms(execStarted);
    const stopMs = await stop();
    return { command, args, exitCode: result.exitCode, signal: result.signal, stdout: result.stdout, stderr: result.stderr,
      truncated: result.truncated,
      placement: where, timing: { bootMs, execMs, stopMs, totalMs: ms(started) } };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await stop().catch(() => {});
  }
}
