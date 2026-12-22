import { setTimeout } from "node:timers/promises";
import { evaluateGuest, placeFleetJob } from "@fabric/client/provider-pool";
import type { GuestArchitecture, GuestRoot, ProviderView, ReadyProviderView } from "@fabric/contract";
import { nativeVmMinimumMiB } from "@fabric/contract/membership";
import { errorMessage } from "@fabric/contract/wire";
import type { EnvironmentConfig } from "./environment-store.ts";
import { matchesRequirements, requirements } from "./requirements.ts";
import { runsNativeSpan } from "./placement.ts";
import { namedReadyProvider } from "./provider-names.ts";

/** With `architecture`, the instruction set its root's programs need. A native Span runs ARM64 guests otherwise. */
type Environment = EnvironmentConfig & { name: string; architecture?: GuestArchitecture | undefined };

/** A paused provider lists the backends it will offer again beside the reason. */
function offeredBackends({ capabilities: { backends, unavailable }, offer }: ReadyProviderView): readonly { kind: string }[] {
  if (backends.length || offer.freeSlots || offer.freeCores) return backends;
  const why = unavailable.at(-1)?.why;
  return unavailable.filter(entry => entry.why === why);
}

/** What the origin of a jobs Span gets. It relays output and starts nothing else. */
export const jobsOriginSize = { cpus: 2, memoryMiB: 1024 };

function guestRequest(record: Environment, views: readonly ProviderView[], root?: GuestRoot) {
  const backend = record.image || record.root ? "native-vm" : record.backend;
  const needs = record.requires && requirements(record.requires);
  const job = { where: { kind: "any" as const }, backend, cpus: record.cpus, memoryMiB: record.memoryMiB, network: record.network, root,
    ...(record.architecture && { architecture: record.architecture }) };
  const ready = views.filter(view => view.state === "ready");
  const span = record.placement === "span";
  const names = span ? record.members ?? [] : [];
  const requested = names.length ? names.map(name => namedReadyProvider(views, name)) : ready;
  if (names.length && new Set(requested.map(view => view.capabilities.id)).size !== names.length) {
    throw new Error("Select each Span provider once.");
  }

  const sharedMemory = (members: readonly ReadyProviderView[]) =>
    record.memoryMiB ?? members.reduce((memory, view) => Math.min(memory, view.capabilities.limits.maxGuestMemoryMiB), 2048);
  /** The provider as this guest would use it, or nothing when it can never run the guest. */
  const suited = (request: typeof job, view: ReadyProviderView): ReadyProviderView | undefined => {
    const { capabilities, offer } = view;
    const offered = { ...capabilities, backends: offeredBackends(view) };
    if (needs && !matchesRequirements(needs, offered)) return;
    const native = runsNativeSpan(offered, record.architecture);
    const memoryMiB = request.memoryMiB ?? Math.min(2048, capabilities.limits.maxGuestMemoryMiB);
    if (backend === "native-vm" && (!native || memoryMiB < nativeVmMinimumMiB || ((record.image || record.root) && !offer.roots))) return;
    if (backend !== "wasm" && native && memoryMiB >= nativeVmMinimumMiB && capabilities.nativeAdmissionRefusal) return;
    // Span uses Wasm on hosts that cannot run its native guest.
    const portable = <T extends { kind: string }>(backends: readonly T[]) => backends.filter(backend => backend.kind !== "native-vm");
    return native ? view : { ...view, capabilities: { ...capabilities,
      backends: portable(capabilities.backends), unavailable: portable(capabilities.unavailable) } };
  };
  const initial = names.length ? { ...job, memoryMiB: sharedMemory(requested) } : job;
  // The origin of a jobs Span runs none of them, so its caller names it first and it stays small.
  const small = record.jobs && names.length ? requested[0] : undefined;
  return { job, span, names, requested, sharedMemory, suited, initial,
    sized: (view: ReadyProviderView): typeof job => view === small ? { ...initial, ...jobsOriginSize } : initial };
}

export function placeEnvironment(record: Environment, views: readonly ProviderView[], root?: GuestRoot) {
  const { job, span, names, requested, sharedMemory, suited, sized: sizedFor } = guestRequest(record, views, root);
  const eligible = (request: typeof job, view: ReadyProviderView) => {
    const candidate = suited(request, view);
    return candidate && placeFleetJob(request, [candidate])?.view;
  };
  const candidates = requested.flatMap(view => {
    const candidate = eligible(sizedFor(view), view);
    if (candidate) return [candidate];
    if (names.length) throw new Error(`Provider ${view.capabilities.name} cannot admit ${record.name}. Check fabric status before retrying.`);
    return [];
  });
  if (!span) {
    const selected = placeFleetJob(job, candidates);
    if (!selected) throw new Error(`No ready fleet provider can admit ${record.name}. Check fabric status before retrying.`);
    return { providers: [selected.view], memoryMiB: record.memoryMiB };
  }
  const sized = { ...job, memoryMiB: sharedMemory(candidates) };
  const members = names.length ? candidates : candidates.filter(view => eligible(sized, view));
  const origin = record.jobs && names.length ? members[0] : placeFleetJob(sized, members)?.view;
  if (members.length < 2 || !origin) {
    throw new Error(`Environment ${record.name} needs at least two ready Span providers that can admit its guest. Check fabric status before retrying.`);
  }
  const others = members.filter(view => view !== origin);
  if (!names.length) others.sort((a, b) => a.capabilities.id.localeCompare(b.capabilities.id));
  return { providers: [origin, ...others], memoryMiB: sized.memoryMiB };
}

/** Why capacity is short now on providers that can run this guest later. Undefined when waiting cannot help. */
function capacityWait(record: Environment, views: readonly ProviderView[], root?: GuestRoot) {
  const { span, names, requested, suited, sized } = guestRequest(record, views, root);
  const possible = requested.flatMap(view => {
    const candidate = suited(sized(view), view);
    const guest = candidate && evaluateGuest(sized(view), candidate, false);
    return !guest || guest.verdict === "incompatible" ? [] : [{ name: view.capabilities.name, why: guest.why }];
  });
  if (possible.length < (names.length || (span ? 2 : 1))) return;
  return possible.flatMap(({ name, why }) => why === undefined ? [] : [`${name}: ${why}`]).join("; ") || undefined;
}

/**
 * Place an environment, waiting like a fleet run while suitable providers are paused or full. `onWait` hears why before
 * each wait.
 */
export async function placeEnvironmentWhenReady(record: Environment, registry: {
  list(): readonly ProviderView[]; refresh(options: { waitForUnreachable: boolean }): Promise<void>;
}, { signal, deadlineAt, root, onWait, select = views => views, now = () => performance.now(),
  pause = () => setTimeout(500, undefined, { signal }) }: {
  signal: AbortSignal; deadlineAt: number; root?: GuestRoot | undefined; onWait?: (why: string) => void;
  select?: (views: readonly ProviderView[]) => readonly ProviderView[]; now?: () => number; pause?: () => Promise<unknown>;
}) {
  for (;;) {
    signal.throwIfAborted();
    const views = select(registry.list());
    try { return placeEnvironment(record, views, root); }
    catch (error) {
      const why = capacityWait(record, views, root);
      if (why === undefined) throw error;
      if (now() >= deadlineAt) throw new Error(`${errorMessage(error)} ${why}.`, { cause: error });
      onWait?.(why);
    }
    try {
      await pause();
      await registry.refresh({ waitForUnreachable: false });
    } catch (error) { signal.throwIfAborted(); throw error; }
  }
}
