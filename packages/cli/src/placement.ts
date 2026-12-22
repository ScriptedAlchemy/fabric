import { placeFleetJob } from "@fabric/client/provider-pool";
import { guestArchitecture, guestPlatform } from "@fabric/contract";
import type { GuestArchitecture, GuestJob, GuestNetwork, GuestRoot, ProviderView, ReadyProviderView } from "@fabric/contract";
import { nativeVmMinimumMiB, wasmCpuStateRefusal, wasmGuestMaximumMiB } from "@fabric/contract/membership";
import type { GuestSize } from "./local.ts";
import type { Job } from "./jobs.ts";
import { localBaseline, median } from "./job-summary.ts";
import { spanWidth } from "./span-width.ts";
import { UsageError } from "./usage.ts";

type Choice = { distributed: false; reason: string; uncertain?: string }
  | { distributed: true; reason: string; width?: number };

function spanChoices(jobs: readonly Job[], workload: string): (availableWidth: number) => Choice {
  // History is ordered by start time. Overlapping jobs can finish in a different order.
  const matching = jobs.filter(job => job.workload === workload && job.finished !== undefined)
    .sort((a, b) => b.finished! - a.finished!);
  const here = (reason: string): Choice => ({ distributed: false, reason });
  const latest = matching[0];
  if (latest?.state === "unknown" || latest?.state === "lost") {
    const uncertain = `The last matching job ended with status ${latest.state}. Check for side effects before retrying.`;
    return () => ({ distributed: false, reason: uncertain + " Running locally.", uncertain });
  }
  const localMs = localBaseline(matching, workload);
  const lastSpan = matching.find(job => job.mode === "span");
  if (localMs === undefined) return () => here("No successful local history yet. Establishing a local baseline.");
  if (!lastSpan) return () => ({ distributed: true, reason: "A local result is available. Trying eligible child processes on the fleet for this invocation." });
  if (lastSpan.state !== "succeeded") return () => here("The last distributed run did not succeed. Use --distributed to try again.");
  if ((lastSpan.distribution?.successfulRemoteProcesses ?? 0) <= 0) {
    return () => here("The last distributed run had no successful child processes on another provider.");
  }

  const widths = new Map<number, number[]>();
  const latestWidth = spanWidth(lastSpan);
  let sinceFirstSample = 0;
  for (const job of matching.toReversed()) {
    const elapsed = job.finished! - job.started;
    if (job.state !== "succeeded" || !Number.isFinite(elapsed) || elapsed <= 0) continue;
    if (job.mode === "local") sinceFirstSample++;
    if (job.mode !== "span") continue;
    const width = job === lastSpan ? latestWidth : spanWidth(job);
    if (width === undefined) continue;
    const samples = widths.get(width);
    if (samples) {
      samples.push(elapsed);
      sinceFirstSample++;
    } else {
      widths.set(width, [elapsed]);
      sinceFirstSample = 0;
    }
  }

  if (!widths.size) return () => here("No verified distributed timing. Use --distributed to try again.");

  const timings = [...widths].map(([width, samples]) => ({ width, elapsed: median(samples.slice(-5)) }))
    .sort((a, b) => a.elapsed - b.elapsed || a.width - b.width);
  const widest = Math.max(...widths.keys());
  const exploring = latestWidth !== undefined && sinceFirstSample >= 3 &&
    !jobs.some(job => job.workload === workload && job.mode === "span" && job.finished === undefined);
  return availableWidth => {
    if (exploring) {
      for (let width = 2; width <= availableWidth && width < widest; width++) {
        if (!widths.has(width)) return { distributed: true, width, reason: `Trying an unmeasured ${width}-provider Span on this invocation.` };
      }
    }
    const available = timings.filter(timing => timing.width <= availableWidth);
    const best = available[0];
    if (!best) return here("No measured Span width can fit the ready providers. Running locally.");
    const medians = available.map(({ width, elapsed }) => `${elapsed} ms with ${width} providers`);
    const reason = `Recent successful runs including startup had medians of ${localMs} ms locally, ${medians.join(", ")}.`;
    return best.elapsed < localMs ? { distributed: true, width: best.width, reason } : here(reason);
  };
}

/** Why a direct guest cannot use this provider's native VM, which leaves an unpinned member on Wasm. */
const nativeNetworkBlock = ({ capabilities }: ReadyProviderView, network: GuestNetwork | undefined) =>
  network === "direct" ? capabilities.nativeNetworkRefusal : undefined;

const arm64 = guestArchitecture("arm64");
const amd64 = guestArchitecture("amd64");

/**
 * The instruction set every member of a Span runs. Members share files, so one Span never mixes instruction sets. A
 * native Span takes the requested platform, or the one platform its candidates run. Everything else is ARM64, which
 * is also what a Wasm member runs.
 */
export function spanArchitecture(candidates: readonly ReadyProviderView[], backend: GuestJob["backend"], requested?: GuestArchitecture) {
  if (backend !== "native-vm") return arm64;
  const native = candidates.filter(view => view.capabilities.backends.some(offer => offer.kind === "native-vm"));
  const architectures = new Set(native.map(view => view.capabilities.architecture));
  const architecture = requested ?? (architectures.size === 1 ? [...architectures][0]! : arm64);
  if (architecture !== arm64 && architecture !== amd64) {
    throw new UsageError(`Fabric has no native Span agent for ${guestPlatform(architecture)}. Use linux/arm64 or linux/amd64.`);
  }
  return architecture;
}

/**
 * The most vCPUs a native guest brings online. The x86-64 image keeps its defconfig's NR_CPUS of 64, so a larger
 * guest would reserve cores it cannot run on.
 */
export function guestCpuLimit(architecture: GuestArchitecture) {
  return architecture === amd64 ? 64 : Infinity;
}

/** Whether a provider boots a native Span member of this instruction set. */
export function runsNativeSpan({ architecture, backends }: Pick<ReadyProviderView["capabilities"], "architecture"> & { backends: readonly { kind: string }[] },
  wanted = arm64) {
  return architecture === wanted && backends.some(backend => backend.kind === "native-vm");
}

/**
 * Why a Span member can never boot this guest, whatever capacity it frees. A member boots a native VM on
 * a provider of the Span's architecture unless
 * the job pins Wasm, the guest is below the native minimum, or a direct guest finds no native network. Otherwise it
 * boots Wasm, which has its own RAM and CPU-state limits. A native guest never falls back to Wasm when its work disk
 * cannot be made.
 */
export function memberBootRefusal(view: ReadyProviderView, size: GuestSize, required: GuestJob["backend"], network?: GuestNetwork,
  architecture?: GuestArchitecture) {
  const { name, limits, nativeAdmissionRefusal } = view.capabilities;
  const sentence = (text: string) => text.endsWith(".") ? text : text + ".";
  const blocked = nativeNetworkBlock(view, network);
  const memory = size.memoryMiB ?? Math.min(wasmGuestMaximumMiB, limits.maxGuestMemoryMiB);
  const runsNative = runsNativeSpan(view.capabilities, architecture);
  const diskRefusal = nativeAdmissionRefusal ? sentence(`${name}: ${nativeAdmissionRefusal}`) : undefined;
  if (size.cpus !== undefined && size.cpus > limits.cores) return `${name} allows at most ${limits.cores} vCPUs per guest.`;
  if (memory > limits.maxGuestMemoryMiB) return `${name} allows at most ${limits.maxGuestMemoryMiB} MiB per guest.`;
  if (required === "native-vm") {
    if (blocked) return sentence(`${name}: ${blocked}`);
    if (!runsNative) return `${name} cannot boot a ${guestPlatform(architecture ?? arm64)} native VM guest.`;
    if (memory < nativeVmMinimumMiB) return `A native VM guest needs at least ${nativeVmMinimumMiB} MiB and this one has ${memory} MiB.`;
    return diskRefusal;
  }
  if (required !== "wasm" && !blocked && runsNative && memory >= nativeVmMinimumMiB) return diskRefusal;
  const why = memory > wasmGuestMaximumMiB ? `A Wasm guest takes at most ${wasmGuestMaximumMiB} MiB and this one needs ${memory} MiB`
    : wasmCpuStateRefusal(size.cpus ?? 1, memory);
  if (!why) return undefined;
  return blocked ? `${sentence(`${name}: ${blocked}`)} Its Wasm fallback cannot boot the guest. ${sentence(why)}`
    : `${name} runs this Span member in Wasm. ${sentence(why)}`;
}

/**
 * The size every member of a Span receives. A rootless guest with no memory takes the smallest member limit, capped at
 * the Wasm maximum. A rooted guest keeps an omitted memory, so each provider applies its own default.
 */
export function spanMemberSize(size: GuestSize, selected: readonly ReadyProviderView[], rooted: boolean): GuestSize {
  if (rooted || size.memoryMiB !== undefined) return size;
  return { ...size, memoryMiB: Math.min(wasmGuestMaximumMiB, ...selected.map(view => view.capabilities.limits.maxGuestMemoryMiB)) };
}

/** Refuses an explicit member list before anything is published or started when a member can never boot the guest. */
export function assertMembersBoot(selected: readonly ReadyProviderView[], size: GuestSize, required: GuestJob["backend"], network: GuestNetwork | undefined,
  rooted: boolean, architecture?: GuestArchitecture) {
  const common = spanMemberSize(size, selected, rooted);
  const refusals = selected.flatMap(view => memberBootRefusal(view, common, required, network, architecture) ?? []);
  if (refusals.length) throw new UsageError(`Every selected Span member must be able to boot this guest. ${refusals.join(" ")} Choose other providers or a smaller guest.`);
}

export function hasRootCapacity({ offer }: ReadyProviderView, { memoryMiB }: GuestSize) {
  return !!offer.roots && (memoryMiB === undefined || memoryMiB <= offer.freeMemoryMiB);
}

export function eligibleMembers(views: readonly ProviderView[], size: GuestSize, required?: GuestJob["backend"], root?: GuestRoot, needsRoot = !!root,
  network?: GuestNetwork, architecture?: GuestArchitecture) {
  return views.filter((view): view is ReadyProviderView => {
    if (view.state !== "ready") return false;
    if (needsRoot && !hasRootCapacity(view, size)) return false;
    const native = runsNativeSpan(view.capabilities, architecture);
    if (!native && required === "native-vm") return false;
    return !!placeFleetJob({ where: { kind: "any" }, ...size, backend: native ? required : "wasm", root, network }, [view]);
  }).sort((a, b) => a.capabilities.name.localeCompare(b.capabilities.name) || a.capabilities.id.localeCompare(b.capabilities.id));
}

function localPlacement(reason: string) {
  return { mode: "local" as const, reason };
}

export async function automaticPlacement(
  jobs: readonly Job[], workload: string, size: GuestSize, native: boolean, architecture?: GuestArchitecture,
  providers: () => Promise<readonly ProviderView[] | undefined> = placementProviders,
) {
  const choose = spanChoices(jobs, workload);
  const choice = choose(Infinity);
  if (!choice.distributed) return localPlacement(choice.reason);
  if (native && architecture !== undefined && architecture !== "arm64") {
    return localPlacement(`Running locally for ${guestPlatform(architecture)}. Native Span agents require an ARM64 guest.`);
  }
  const views = await providers();
  if (!views) return localPlacement("No local provider. Running locally. Use fabric init to start a fleet.");
  const eligible = eligibleMembers(views, size, native ? "native-vm" : undefined, undefined, native);
  if (eligible.length < 2) {
    return localPlacement(`Only ${eligible.length} of ${views.length} providers can admit this guest now. Running locally. See fabric status.`);
  }
  const actual = choose(eligible.length);
  return actual.distributed ? spanPlacement(eligible, actual) : localPlacement(actual.reason);
}

async function placementProviders() {
  const { discoverMembership } = await import("./enrollment.ts");
  const membership = await discoverMembership().catch(error => {
    if (error.cause?.code !== "ENOENT" && error.cause?.code !== "ECONNREFUSED") throw error;
  });
  return membership?.registry.list();
}

function spanPlacement(eligible: readonly ReadyProviderView[], { reason, width }: Extract<Choice, { distributed: true }>) {
  const idle = ({ offer }: ReadyProviderView) => offer.freeCores * (100 - (offer.hostCpuPercent ?? 50));
  const selected = width !== undefined && width < eligible.length ? eligible.toSorted((a, b) => idle(b) - idle(a)).slice(0, width) : eligible;
  const members = selected.map(({ capabilities: { name, id } }) => ({ name, id }));
  return { mode: "span" as const, members, reason: reason + " Eligible providers: " + members.map(m => m.name).join(", ") + "." };
}

export async function automaticProjectPlacement(jobs: readonly Job[], workload: string, size: GuestSize,
  { native, architecture, allowSpan }: { native: boolean; architecture: GuestArchitecture | undefined; allowSpan: boolean },
  providers: () => Promise<readonly ProviderView[] | undefined> = placementProviders) {
  const choose = spanChoices(jobs, workload);
  const choice = choose(Infinity);
  if (!choice.distributed && choice.uncertain) return localPlacement(choice.uncertain);
  const views = await providers();
  if (!views) return localPlacement("No local provider. Use fabric init to start a fleet.");
  if (allowSpan && choice.distributed && (!native || architecture === undefined || architecture === "arm64")) {
    const eligible = eligibleMembers(views, size, native ? "native-vm" : undefined, undefined, native);
    const actual = choose(eligible.length);
    if (eligible.length >= 2 && actual.distributed) return spanPlacement(eligible, actual);
  }
  const candidates = views.filter((view): view is ReadyProviderView =>
    view.state === "ready" && (!native || hasRootCapacity(view, size)));
  const fit = placeFleetJob({ where: { kind: "any" }, ...size, backend: native ? "native-vm" : undefined, architecture }, candidates);
  if (!fit) return localPlacement("No ready provider can admit this guest now. See fabric status.");
  return { mode: "fleet" as const, architecture: native ? fit.view.capabilities.architecture : undefined,
    reason: "The scheduler selects one ready provider with capacity for this job." };
}
