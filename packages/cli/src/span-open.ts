import type { SpanMember, SpanProvider, SpanReport } from "@fabric/client/span";
import { runOnSpan } from "@fabric/client/span-run";
import type { SpanCommandResult, SpanRunOptions } from "@fabric/client/span-run";
import { fabricHome } from "@fabric/provider/provider-identity";
import { prepareFleetGuest } from "./fleet.ts";
import { parseMountArgument } from "./mount-argument.ts";
import { resolveGuestRequest } from "./run.ts";
import { openFleetSpan, prepareSpanMembers, selectSpanProviders } from "./span.ts";

export interface OpenSpanOptions {
  /** Provider names or IDs, one member each. Every ready provider when absent. */
  providers?: readonly string[];
  /** The provider whose member runs each command. The first selected provider when absent. */
  origin?: string;
  /** vCPUs of each member. */
  cpus?: number;
  /** Guest RAM of each member. At most 2048 MiB, or the smallest provider limit, when absent. */
  memoryMiB?: number;
  backend?: "wasm" | "native-vm";
  /** A local Docker image reference to boot every member from. Native VM members only. */
  image?: string;
  /** An uncompressed root filesystem tar to boot every member from. Native VM members only. */
  root?: string;
  /** Fabric exports every member mounts at the same path. */
  mounts?: readonly { export: string; at: string; mode?: "ro" | "rw" }[];
  /** The FABRIC_HOME of the running provider whose enrollment submits the members. */
  home?: string;
  /** How long admission and startup may take. */
  deadlineMs?: number;
  /** Cancels the span and every command on it. */
  signal?: AbortSignal;
  /** Lines the member agents write about themselves. */
  onDiagnostic?: (provider: SpanProvider, text: string) => void;
  /** The fabric-span agent. The CLI build's copy when absent. */
  agent?: Uint8Array;
  /** Where to look for the RoCEv2 root helper. The CLI build when absent. */
  assetBase?: URL;
}

/** A span whose members stay booted until it closes. Commands run one at a time in the origin member. */
export interface OpenSpan {
  readonly members: readonly SpanMember[];
  run(command: string, args?: readonly string[], options?: SpanRunOptions): Promise<SpanCommandResult>;
  /** Waits for the commands already started, ends every member and reports. */
  close(): Promise<SpanReport>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** Start one guest per provider with this machine's enrollment and connect them as one span. */
export async function openSpan(options: OpenSpanOptions = {}): Promise<OpenSpan> {
  const { providers: names, origin: originName, cpus, memoryMiB, backend, image, root, mounts = [], home,
    deadlineMs = 60_000, onDiagnostic, agent, assetBase } = options;
  if (backend !== undefined && backend !== "wasm" && backend !== "native-vm") throw new TypeError("backend must be wasm or native-vm.");
  if (image !== undefined && root !== undefined) throw new TypeError("Pass an image or a root, not both.");
  const native = image !== undefined || root !== undefined;
  if (native && backend === "wasm") throw new TypeError("A span with an image or a root needs native-vm.");
  const pinned = native ? "native-vm" : backend;
  const parsed = mounts.map(mount => parseMountArgument(`${mount.export}:${mount.at}${mount.mode ? `:${mount.mode}` : ""}`));
  const signal = options.signal ?? new AbortController().signal;
  const { request, image: inspected, container } = await resolveGuestRequest(
    { command: ["/bin/sh"], size: { ...(cpus !== undefined && { cpus }), ...(memoryMiB !== undefined && { memoryMiB }) }, ...(root !== undefined && { root }) },
    image, signal);
  const opened = Promise.withResolvers<OpenSpan>();
  const start = async (archive: string | undefined) => {
    await using fleet = await prepareFleetGuest(archive, { ...(home !== undefined && { home }), signal, ...(assetBase && { assetBase }) });
    const selected = await selectSpanProviders(fleet, names);
    const providers = selected.map(({ capabilities: { id, name } }) => ({ id, name }));
    const matches = originName === undefined ? providers.slice(0, 1) : providers.filter(({ id, name }) => originName === id || originName === name);
    if (matches.length !== 1) throw new TypeError(`origin must name exactly one of the selected providers: ${providers.map(({ name }) => name).join(", ")}.`);
    const binaries = await prepareSpanMembers(fleet, selected, pinned, agent);
    const size = { ...request.size, memoryMiB: request.size.memoryMiB ?? Math.min(2048, ...selected.map(view => view.capabilities.limits.maxGuestMemoryMiB)) };
    const span = await openFleetSpan(fleet, binaries, providers, matches[0]!.id, { ...request, size, ...(archive !== undefined && { root: archive }) },
      { home: home ?? fabricHome(), mounts: parsed, deadlineMs, backend: pinned },
      { signal, ...(onDiagnostic && { diagnostic: (provider: SpanProvider, bytes: Buffer) => onDiagnostic(provider, bytes.toString()) }) });
    try {
      const ready = await span.ready();
      if ("error" in ready) {
        await span.close().catch(() => {});
        throw new Error(ready.error);
      }
      let report: Promise<SpanReport> | undefined;
      const close = () => report ??= span.close().finally(() => lifetime);
      opened.resolve({ run: (command, args, options) => runOnSpan(span, command, args, options), members: ready, close,
        async [Symbol.asyncDispose]() { await close(); } });
    } catch (error) {
      // The caller hears at once, with no handle to close.
      opened.reject(error);
      throw error;
    } finally {
      // The span's export and scratch directory, and then the image archive, go once every member has ended,
      // however the span ended.
      await span.ended();
    }
  };
  const lifetime: Promise<void> = inspected && container ? container.withImageArchive(inspected, signal, start) : start(request.root);
  lifetime.catch(error => opened.reject(error));
  return opened.promise;
}
