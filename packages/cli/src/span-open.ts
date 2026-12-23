import type { SpanMember, SpanProvider, SpanReport } from "@fabric/client/span";
import { runOnSpan } from "@fabric/client/span-run";
import type { SpanCommandResult, SpanRunOptions } from "@fabric/client/span-run";
import { parseGuestPlatform, parseMount } from "@fabric/contract";
import type { GuestArchitecture, GuestNetwork } from "@fabric/contract";
import { fabricHome } from "@fabric/provider/provider-identity";
import { openFleet, prepareFleetGuest, spanGuest } from "./fleet.ts";
import { openCoherentSpan } from "./coherent-span.ts";
import { openFleetSpan, prepareSpanMembers, selectSpanAdmission, selectSpanProviders, spanRootFits, type SpanWorkspace } from "./span.ts";
import { assertMembersBoot, spanArchitecture } from "./placement.ts";
import type { SpanScratchOwner } from "./span-scratch.ts";
import { guestAdmissionMs } from "./usage.ts";

export interface OpenSpanOptions {
  /** Provider names or IDs, one member each. Every ready provider when absent. */
  providers?: readonly string[];
  /**
   * The provider whose member runs each command. When absent, the first selected provider. With `resources: "available"`
   * and no `providers`, this home's own provider when it is a member, because it exports the session's workspace.
   */
  origin?: string;
  /** vCPUs of each member. */
  cpus?: number;
  /** Guest RAM of each member. At most 2048 MiB, or the smallest provider limit, when absent. */
  memoryMiB?: number;
  /** The size of the origin's guest when it differs from the other members'. */
  originSize?: { cpus: number; memoryMiB: number };
  /** Give each native member its machine's store. Every command of the span can change it. */
  machineStore?: true;
  /**
   * Require one Linux guest whose threads share writable memory across hosts. Refused when this home has no backend that
   * provides it. Without this, each member is a guest with memory of its own.
   */
  memory?: "coherent";
  /** Size each native guest from its provider's available CPU and RAM. */
  resources?: "available";
  backend?: "wasm" | "native-vm";
  network?: GuestNetwork;
  /** A local Docker image reference to boot every member from. Native VM members only. */
  image?: string;
  /** An uncompressed root filesystem tar to boot every member from. Native VM members only. */
  root?: string;
  /**
   * The platform of the image or root, linux/arm64 or linux/amd64. Every member runs it natively. Without providers,
   * only providers of this platform are members. Absent, the Span takes the one platform its native providers run, or
   * linux/arm64 when they run both.
   */
  platform?: string;
  /** Fabric exports every member mounts at the same path. Snapshot IDs select read-only inputs. */
  mounts?: readonly { export: string; at: string; mode?: "ro" | "rw"; snapshot?: string }[];
  /** The FABRIC_HOME of the running provider whose enrollment submits the members. */
  home?: string;
  /** Admission and startup budget. Defaults to 15 minutes with a root or image and 60 seconds otherwise. */
  deadlineMs?: number;
  /** Cancels the span and every command on it. */
  signal?: AbortSignal;
  /** Lines the member agents write about themselves. */
  onDiagnostic?: (provider: SpanProvider, text: string) => void;
  /** Reads the fabric-span agent for a guest architecture. The CLI build's copy when absent. */
  agent?: (architecture: GuestArchitecture) => Promise<Uint8Array>;
  /** Where to look for the RoCEv2 root helper. The CLI build when absent. */
  assetBase?: URL;
}

/** A span whose members stay booted until it closes. Commands run one at a time in the origin member. */
export interface OpenSpan {
  readonly members: readonly SpanMember[];
  /** Session-owned storage and a sidecar runner used by the SDK. */
  readonly workspace?: SpanWorkspace & { runHost(command: string, args: readonly string[], options: SpanRunOptions): Promise<SpanCommandResult> };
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
    onDiagnostic, agent, assetBase, network, resources, originSize, machineStore } = options;
  if (options.memory !== undefined && options.memory !== "coherent") throw new TypeError("memory must be coherent.");
  if (network !== undefined && network !== "direct" && network !== "isolated") throw new TypeError("network must be isolated or direct.");
  if (backend !== undefined && backend !== "wasm" && backend !== "native-vm") throw new TypeError("backend must be wasm or native-vm.");
  if (image !== undefined && root !== undefined) throw new TypeError("Pass an image or a root, not both.");
  if (options.memory) {
    if (scratchOwner) throw new TypeError('A named environment cannot use memory: "coherent".');
    if (!agent) throw new TypeError('memory: "coherent" needs the fabric-span agent the SDK supplies.');
    return openCoherentSpan(options, agent);
  }
  const native = image !== undefined || root !== undefined;
  const deadlineAt = performance.now() + (options.deadlineMs ?? guestAdmissionMs(native));
  if (native && backend === "wasm") throw new TypeError("A span with an image or a root needs native-vm.");
  const pinned = native ? "native-vm" : backend;
  if (resources !== undefined && resources !== "available") throw new TypeError("resources must be available.");
  if (resources && (cpus !== undefined || memoryMiB !== undefined)) throw new TypeError("Use resources: available without cpus or memoryMiB.");
  if (resources && pinned !== "native-vm") throw new TypeError("resources: available needs a native-vm backend, image or root.");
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
    await using fleet = await openFleet({ ...(home !== undefined && { home }), signal, ...(assetBase && { assetBase }), roots: native, rootDeadline: deadlineAt });
    const initial = await selectSpanProviders(fleet, names, explicit, signal);
    const members = spanArchitecture(initial, pinned, explicit);
    const { selected, memberSizes } = selectSpanAdmission(initial, names, pinned, native, network, resources === "available", members);
    if (!memberSizes) assertMembersBoot(selected, requested.size, pinned, network, native, members);
    const { request } = await prepareFleetGuest(fleet, requested, image, members, signal, selected);
    spanRootFits(selected, fleet.architecture);
    const providers = selected.map(({ capabilities: { id, name } }) => ({ id, name }));
    // A session workspace is exported by this home's provider. Prefer it for synchronous writes.
    const exporter = !scratchOwner && resources === "available" && !names?.length ? fleet.pool.self?.id : undefined;
    const matches = originName === undefined ? [providers.find(({ id }) => id === exporter) ?? providers[0]!] : providers.filter(({ id, name }) => originName === id || originName === name);
    if (matches.length !== 1) throw new TypeError(`origin must name exactly one of the selected providers: ${providers.map(({ name }) => name).join(", ")}.`);
    const binaries = await prepareSpanMembers(selected, pinned, members, agent);
    const guest = memberSizes ? request : spanGuest(request, selected, !!fleet.root);
    const span = await openFleetSpan(fleet, binaries, providers, matches[0]!.id, guest,
      { home: home ?? fabricHome(), mounts: parsed, deadlineAt, backend: pinned, workspace: !scratchOwner,
        ...(memberSizes && { memberSizes }), ...(originSize && { originSize }), ...(machineStore && { machineStore }), deadlineHint: "Pass a larger deadlineMs to openSpan to allow longer." },
      { signal, ...(onDiagnostic && { diagnostic: (provider: SpanProvider, bytes: Buffer) => onDiagnostic(provider, bytes.toString()) }) }, scratchOwner);
    try {
      const members = await span.ready();
      if ("error" in members) {
        await span.close().catch(() => {});
        throw new Error(members.error);
      }
      let report: Promise<SpanReport> | undefined;
      const close = () => report ??= span.close().finally(() => lifetime);
      opened.resolve({ members, close, ended: () => lifetime, ...(span.workspace && { workspace: {
        ...span.workspace, runHost: (command: string, args: readonly string[], options: SpanRunOptions) => runOnSpan(span, command, args, { ...options, background: true }),
      } }),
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
