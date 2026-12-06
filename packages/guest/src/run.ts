// One local command lifecycle: boot, observe Linux, execute, report and stop.
import { guestProbe, kernelCpuLimit, parseGuestProbe } from "./kernel-info.ts";

import type { ExecOptions, ExecResult, KernelSource } from "unkernel";
import type { BootOptions } from "./boot-options.ts";

export interface GuestRunOptions {
  cpus?: number | undefined;
  onlineCpus?: number | undefined;
  memoryMiB?: number | undefined;
  kernel?: KernelSource | undefined;
  input?: string | Uint8Array | undefined;
  env?: Record<string, string> | string[] | undefined;
  cwd?: string | undefined;
  user?: string | number | undefined;
  signal?: AbortSignal | undefined;
  onEvent?: (event: GuestEvent) => void;
}

/** Progress from a local run: `boot`, `exec`, `stop` and the native VM's phases. */
export interface GuestEvent {
  type: string;
  [field: string]: unknown;
}

export interface LocalPlacement {
  mode: "local";
  memoryMiB: number | undefined;
  transport?: { kind: "none"; reason: "one host" };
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
  placement: LocalPlacement;
  timing: RunTiming;
}

type TextExecOptions = Omit<ExecOptions, "encoding">;

interface RunGuest {
  memoryMiB?: number;
  stats?(): { cpus?: number };
  exec(file: string, args: readonly string[], options: TextExecOptions): Promise<ExecResult>;
  stop(): Promise<unknown>;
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
  return { mode: "local", memoryMiB, transport: { kind: "none", reason: "one host" },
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
  const { cpus, onlineCpus, memoryMiB, kernel, input, env, cwd, user, signal, onEvent = () => {} } = options;
  signal?.throwIfAborted();
  const environment = Array.isArray(env) ? Object.fromEntries(env.map(entry => {
    const separator = typeof entry === "string" ? entry.indexOf("=") : -1;
    if (separator < 1) throw new TypeError("run() environment entries must be NAME=value strings");
    return [entry.slice(0, separator), entry.slice(separator + 1)];
  })) : env;
  const emit = (type: string, value: Record<string, unknown> = {}) => { try { onEvent({ type, ...value }); } catch {} };
  const started = performance.now();
  const ms = (from: number) => Math.round(performance.now() - from);
  emit("boot", { cpus, memoryMiB, hosts: 1 });
  const vm = await boot({ kernel, cpus, memoryMiB, signal, ...(onlineCpus !== undefined && { onlineCpus }) });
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
    const result = await exec(command, args, {
      ...(input !== undefined && { input }), ...(environment !== undefined && { env: environment }),
      ...(cwd !== undefined && { cwd }), ...(user !== undefined && { user }),
    });
    const execMs = ms(execStarted);
    const stopMs = await stop();
    return { command, args, exitCode: result.exitCode, signal: result.signal, stdout: result.stdout, stderr: result.stderr,
      placement: where, timing: { bootMs, execMs, stopMs, totalMs: ms(started) } };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await stop().catch(() => {});
  }
}
