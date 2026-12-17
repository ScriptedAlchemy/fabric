import type { SpanMember, SpanProvider, SpanReport } from "@fabric/client/span";
import { runOnSpan } from "@fabric/client/span-run";
import type { SpanCommandResult, SpanRunOptions } from "@fabric/client/span-run";
import { parseGuestPlatform, parseMount } from "@fabric/contract";
import type { GuestNetwork } from "@fabric/contract";
import { fabricHome } from "@fabric/provider/provider-identity";
import { attachImage, openFleet, selectDirectNetworkingProviders } from "./fleet.ts";
import { resolveGuestRequest } from "./run.ts";
import { openFleetSpan, prepareSpanMembers, selectSpanProviders, spanRootFits } from "./span.ts";
import type { SpanScratchOwner } from "./span-scratch.ts";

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
  network?: GuestNetwork;
  /** A local Docker image reference to boot every member from. Native VM members only. */
  image?: string;
  /** An uncompressed root filesystem tar to boot every member from. Native VM members only. */
  root?: string;
  /**
   * The platform of the image or root, such as linux/arm64. Without providers, only providers of this platform are
   * members. Absent, an image takes the one platform of the selected providers.
   */
  platform?: string;
  /** Fabric exports every member mounts at the same path. Snapshot IDs select read-only inputs. */
  mounts?: readonly { export: string; at: string; mode?: "ro" | "rw"; snapshot?: string }[];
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
  /** Settles after the members stop and their resources are released, including on provider loss. */
  ended(): Promise<void>;
  run(command: string, args?: readonly string[], options?: SpanRunOptions): Promise<SpanCommandResult>;
  /** Waits for the commands already started, ends every member and reports. */
  close(): Promise<SpanReport>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** Start one guest per provider with this machine's enrollment and connect them as one span. */
export async function openSpan(options: OpenSpanOptions = {}, scratchOwner?: SpanScratchOwner): Promise<OpenSpan> {
  const { providers: names, origin: originName, cpus, memoryMiB, backend, image, root, platform, mounts = [], home,
    deadlineMs = 60_000, onDiagnostic, agent, assetBase, network } = options;
  if (network !== undefined && network !== "direct" && network !== "isolated") throw new TypeError("network must be isolated or direct.");
  if (backend !== undefined && backend !== "wasm" && backend !== "native-vm") throw new TypeError("backend must be wasm or native-vm.");
  if (image !== undefined && root !== undefined) throw new TypeError("Pass an image or a root, not both.");
  const native = image !== undefined || root !== undefined;
  if (native && backend === "wasm") throw new TypeError("A span with an image or a root needs native-vm.");
  const pinned = native ? "native-vm" : backend;
  const architecture = platform === undefined ? undefined : parseGuestPlatform(platform);
  if (architecture && !native) throw new TypeError("platform selects the platform of an image or a root.");
  if (architecture && !architecture.ok) throw new TypeError("platform must be linux/ARCH, such as linux/arm64.");
  const explicit = architecture?.value;
  const parsed = mounts.map(({ export: name, at, mode, snapshot }) => {
    const mount = parseMount({ export: name, at, mode: mode ?? (snapshot === undefined ? "rw" : "ro"),
      ...(snapshot !== undefined && { snapshot }) });
    if (!mount.ok) throw new TypeError(mount.error.message);
    return mount.value;
  });
  const signal = options.signal ?? new AbortController().signal;
  const requested = { command: ["/bin/sh"] as const, size: { ...(cpus !== undefined && { cpus }), ...(memoryMiB !== undefined && { memoryMiB }) },
    ...(root !== undefined && { root }), ...(network !== undefined && { network }) };
  const opened = Promise.withResolvers<OpenSpan>();
  const start = async () => {
    await using fleet = await openFleet({ ...(home !== undefined && { home }), signal, ...(assetBase && { assetBase }), roots: native });
    const initial = await selectSpanProviders(fleet, names, explicit, signal);
    // A Span has one member per selected provider. Direct mode must not silently shrink that membership.
    const selected = selectDirectNetworkingProviders(initial, network, true,
      names?.length ? `span provider ${names.join(", ")}` : "the selected Span members");
    const { request } = image !== undefined
      ? await attachImage(fleet, requested, image, explicit, signal, selected)
      : await resolveGuestRequest(requested, undefined, signal);
    if (root !== undefined) await fleet.attach({ archive: root, ...(explicit && { architecture: explicit }) });
    spanRootFits(selected, fleet.architecture);
    const providers = selected.map(({ capabilities: { id, name } }) => ({ id, name }));
    const matches = originName === undefined ? providers.slice(0, 1) : providers.filter(({ id, name }) => originName === id || originName === name);
    if (matches.length !== 1) throw new TypeError(`origin must name exactly one of the selected providers: ${providers.map(({ name }) => name).join(", ")}.`);
    const binaries = await prepareSpanMembers(selected, pinned, agent);
    const size = { ...request.size, memoryMiB: request.size.memoryMiB ?? Math.min(2048, ...selected.map(view => view.capabilities.limits.maxGuestMemoryMiB)) };
    const span = await openFleetSpan(fleet, binaries, providers, matches[0]!.id, { ...request, size },
      { home: home ?? fabricHome(), mounts: parsed, deadlineMs, backend: pinned },
      { signal, ...(onDiagnostic && { diagnostic: (provider: SpanProvider, bytes: Buffer) => onDiagnostic(provider, bytes.toString()) }) }, scratchOwner);
    try {
      const members = await span.ready();
      if ("error" in members) {
        await span.close().catch(() => {});
        throw new Error(members.error);
      }
      let report: Promise<SpanReport> | undefined;
      const close = () => report ??= span.close().finally(() => lifetime);
      opened.resolve({ members, close, ended: () => lifetime,
        run: (command, args, options) => runOnSpan(span, command, args, { ...options, cwd: options?.cwd || request.cwd || "" }),
        async [Symbol.asyncDispose]() { await close(); } });
    } catch (error) {
      // The caller hears at once, with no handle to close.
      opened.reject(error);
      throw error;
    } finally {
      // The span's export and scratch directory, and then the fleet and the image archive it holds, go once every
      // member has ended, however the span ended.
      await span.ended();
    }
  };
  const lifetime: Promise<void> = start();
  lifetime.catch(error => opened.reject(error));
  // A named session owns the scratch. It can withdraw it after startup fails and the members have stopped.
  if (scratchOwner) return opened.promise.catch(async error => { await lifetime.catch(() => {}); throw error; });
  return opened.promise;
}
