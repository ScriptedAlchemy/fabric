import { placeFleetJob } from "@fabric/client/provider-pool";
import { guestArchitecture, guestPlatform } from "@fabric/contract";
import type { GuestArchitecture, GuestJob, GuestNetwork, GuestRoot, ProviderView, ReadyProviderView } from "@fabric/contract";
import { nativeVmMinimumMiB, wasmCpuStateRefusal, wasmGuestMaximumMiB } from "@fabric/contract/membership";
import type { GuestSize } from "./local.ts";
import { UsageError } from "./usage.ts";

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
