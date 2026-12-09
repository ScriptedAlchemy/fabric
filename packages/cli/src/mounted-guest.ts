import { guestProbe, parseGuestProbe } from "@fabric/guest/kernel-info";
import { openSharedFilesystem } from "@fabric/client/filesystem-client";
import { memberFetch } from "@fabric/client/file-grants";
import { untilAbort } from "@fabric/client/abort";
import { parseMountGrant } from "@fabric/contract";
import type { JobTransfer, TransferLink } from "@fabric/contract";
import type { GuestExecutionJob } from "@fabric/provider/job-server";
import type { ProviderAddress } from "@fabric/contract/membership";
import type { LinkInterface } from "@fabric/contract/transports";
import type { IdentityKey } from "@fabric/contract/membership-tls";
import type { rootRdmaHelper } from "@fabric/guest/rdma";
import { openMountChannel } from "./mounted-rdma.ts";

export type MountedRdma = { helper: NonNullable<Awaited<ReturnType<typeof rootRdmaHelper>>>; floorMiB: number };

interface MountableGuest {
  mount(at: string, filesystem: object, options?: { readOnly?: boolean }): Promise<unknown>;
  exec(file: string, args: readonly string[], options?: {
    signal?: AbortSignal;
    input?: string | Uint8Array;
    env?: Record<string, string>;
    cwd?: string;
    user?: string | number;
  }): Promise<{ exitCode: number | null; signal?: NodeJS.Signals | number | null; stdout: string; stderr: string }>;
  stop(): Promise<unknown>;
}

interface Bootable {
  boot(kernel: Uint8Array | WebAssembly.Module, options: { cpus?: number; memoryMiB?: number; signal?: AbortSignal }): Promise<MountableGuest>;
}

export async function runMountedGuest(machine: Bootable, kernel: Uint8Array | WebAssembly.Module, key: IdentityKey, job: GuestExecutionJob,
  { signal, onEvent }: { signal: AbortSignal; onEvent(event: { type: string }): void },
  providers?: () => Promise<readonly ProviderAddress[]>,
  rdma?: MountedRdma,
  localLinks?: readonly LinkInterface[],
) {
  const mounts = job.mounts ?? [];
  signal.throwIfAborted();
  const started = performance.now();
  const vm = await machine.boot(kernel, { cpus: job.cpus, memoryMiB: job.memoryMiB, signal });
  const opened: { close?(): Promise<void> | void }[] = [];
  const transfers: JobTransfer[] = [];
  const channels = new Map<string, Awaited<ReturnType<typeof openMountChannel>>>();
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
    const locations = providers ? await untilAbort(providers, signal) : [];
    for (const mount of mounts) {
      const grant = parseMountGrant(mount.grant);
      if (!grant.ok) throw new Error(grant.error.message);
      const endpoint = new URL(grant.value.url);
      const links = locations.find(location => location.id === grant.value.exporter && location.url === endpoint.origin)?.links;
      const target = { id: grant.value.exporter, url: endpoint.origin, ...(links && { links }) };
      const recordTransfer = (protocol: "tls" | "rdma", link: TransferLink) => {
        const { at } = mount;
        if (transfers.some(transfer => transfer.kind === "mount" && transfer.at === at && transfer.protocol === protocol &&
            transfer.links.some(used => used.sender === link.sender && used.receiver === link.receiver))) return;
        transfers.push({ kind: "mount", at, protocol, links: [link] });
      };
      const fetch = memberFetch(target, key, link => recordTransfer("tls", link), localLinks);
      const peer = `${target.id}@${target.url}`;
      if (rdma && !channels.has(peer)) {
        channels.set(peer, await openMountChannel(target, key, grant.value, rdma.helper, rdma.floorMiB, signal, localLinks));
      }
      const channel = channels.get(peer);
      const exchange = channel?.bind(grant.value, signal);
      const filesystem = openSharedFilesystem(grant.value, {
        export: grant.value.export, mode: grant.value.mode, job: grant.value.job, exporter: grant.value.exporter,
        url: grant.value.url, signal, fetch: channel && exchange ? async (input, init) => {
          const response = await exchange(input, init);
          recordTransfer("rdma", channel.link);
          return response;
        } : fetch,
      });
      opened.push({ async close() {
        try { await filesystem.close?.(); }
        finally { fetch.close(); }
      } });
      await untilAbort(() => vm.mount(mount.at, filesystem, { readOnly: mount.mode === "ro" }), signal);
    }
    const probe = await untilAbort(() => vm.exec(...guestProbe, { signal }), signal);
    if (probe.exitCode !== 0) throw new Error(`Could not read the guest CPU and memory: ${probe.stderr}`);
    const observed = parseGuestProbe(probe.stdout);
    onEvent({ type: "booted" });
    const execStarted = performance.now();
    const input = typeof job.input === "object" ? Buffer.from(job.input.base64, "base64") : job.input;
    const env = job.env;
    const result = await untilAbort(() => vm.exec(job.command, job.args, {
      signal, ...(input !== undefined && { input }), ...(env !== undefined && { env }),
      ...(job.cwd !== undefined && { cwd: job.cwd }), ...(job.user !== undefined && { user: job.user }),
    }), signal);
    const execMs = Math.round(performance.now() - execStarted);
    const stopMs = await stop();
    return {
      transfers,
      exitCode: result.exitCode, signal: result.signal ?? null, stdout: result.stdout, stderr: result.stderr,
      placement: { mode: "local" as const, guest: { onlineCpus: observed.onlineCpus, online: observed.online,
        ...(observed.linuxMemTotalMiB !== undefined && { linuxMemTotalMiB: observed.linuxMemTotalMiB }) } },
      timing: { bootMs: Math.round(execStarted - started), execMs, stopMs },
    };
  } finally {
    signal.removeEventListener("abort", onAbort);
    await stop().catch(() => {});
    try { await Promise.all(opened.map(async filesystem => { await filesystem.close?.(); })); }
    finally { await Promise.all([...channels.values()].map(channel => channel?.close())); }
  }
}
