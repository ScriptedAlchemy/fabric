import { guestProbe, parseGuestProbe } from "@fabric/guest/kernel-info";
import { execPiped } from "@fabric/guest/run";
import { untilAbort } from "@fabric/client/abort";
import type { openPeerMount } from "@fabric/client/peer-mount";
import type { JobTransfer } from "@fabric/contract";
import type { GuestExecutionContext, GuestExecutionJob } from "@fabric/provider/job-server";

type MountGuest = (mount: NonNullable<GuestExecutionJob["mounts"]>[number], signal: AbortSignal) => Promise<Awaited<ReturnType<typeof openPeerMount>>>;

type MountableGuest = Parameters<typeof execPiped>[0] & {
  mount(at: string, filesystem: object, options?: { readOnly?: boolean; cache?: "none" }): Promise<unknown>;
  exec(file: string, args: readonly string[], options?: {
    signal?: AbortSignal;
    input?: string | Uint8Array;
    env?: Record<string, string>;
    cwd?: string;
    user?: string | number;
  }): Promise<{ exitCode: number | null; signal?: NodeJS.Signals | number | null; stdout: string; stderr: string;
    truncated?: { stdout: boolean; stderr: boolean } }>;
  stop(): Promise<unknown>;
};

interface Bootable {
  boot(kernel: Uint8Array | WebAssembly.Module, options: { cpus?: number; memoryMiB?: number; signal?: AbortSignal }): Promise<MountableGuest>;
}

export async function runMountedGuest(machine: Bootable, kernel: Uint8Array | WebAssembly.Module, mountFilesystem: MountGuest,
  job: GuestExecutionJob, { signal, onEvent, onStdin }: Omit<GuestExecutionContext, "id">) {
  const mounts = job.mounts ?? [];
  signal.throwIfAborted();
  const started = performance.now();
  const vm = await machine.boot(kernel, { cpus: job.cpus, memoryMiB: job.memoryMiB, signal });
  const opened: { at: `/${string}`; fs: Awaited<ReturnType<typeof openPeerMount>> }[] = [];
  let stopping: Promise<number> | undefined;
  const stop = () => stopping ??= (async () => {
    const from = performance.now();
    await vm.stop();
    return Math.round(performance.now() - from);
  })();
  const onAbort = () => { void stop().catch(() => {}); };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    // Boot may finish after its caller was cancelled. Teardown still owns this VM.
    signal.throwIfAborted();
    for (const mount of mounts) {
      const fs = await mountFilesystem(mount, signal);
      opened.push({ at: mount.at, fs });
      // A native guest always mounts uncached. A Wasm guest caches for up to a second unless the job needs coherent reads.
      await untilAbort(() => vm.mount(mount.at, fs, { readOnly: mount.mode === "ro", ...(mount.coherent && { cache: "none" as const }) }), signal);
    }
    const probe = await untilAbort(() => vm.exec(...guestProbe, { signal }), signal);
    if (probe.exitCode !== 0) throw new Error(`Could not read the guest CPU and memory: ${probe.stderr}`);
    const observed = parseGuestProbe(probe.stdout);
    onEvent({ type: "booted" });
    const execStarted = performance.now();
    const input = typeof job.input === "object" ? Buffer.from(job.input.base64, "base64") : job.input;
    const env = job.env;
    const options = {
      signal, ...(env !== undefined && { env }),
      ...(job.cwd !== undefined && { cwd: job.cwd }), ...(job.user !== undefined && { user: job.user }),
    };
    const result = await untilAbort(() => onStdin
      ? execPiped(vm, job.command, job.args, { ...options, onStdin,
        onOutput: (stream, data) => onEvent({ type: "output", stream, data }) })
      : vm.exec(job.command, job.args, { ...options, ...(input !== undefined && { input }) }), signal);
    const execMs = Math.round(performance.now() - execStarted);
    const stopMs = await stop();
    const transfers: JobTransfer[] = opened.flatMap(({ at, fs }) => {
      const transfer = fs.transfer(at);
      return transfer ? [transfer] : [];
    });
    return {
      transfers,
      exitCode: result.exitCode, signal: result.signal ?? null, stdout: result.stdout, stderr: result.stderr,
      ...(result.truncated && { truncated: result.truncated }),
      placement: { mode: "local" as const, guest: { onlineCpus: observed.onlineCpus, online: observed.online,
        ...(observed.linuxMemTotalMiB !== undefined && { linuxMemTotalMiB: observed.linuxMemTotalMiB }) } },
      timing: { bootMs: Math.round(execStarted - started), execMs, stopMs },
    };
  } finally {
    signal.removeEventListener("abort", onAbort);
    await stop().catch(() => {});
    const cleanup = await Promise.allSettled(opened.map(({ fs }) => fs.close()));
    const failed = cleanup.find(item => item.status === "rejected");
    if (failed && !signal.aborted) throw failed.reason;
  }
}
