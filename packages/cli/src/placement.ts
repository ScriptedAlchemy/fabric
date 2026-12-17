import { placeFleetJob } from "@fabric/client/provider-pool";
import { guestPlatform } from "@fabric/contract";
import type { GuestArchitecture, ProviderView, ReadyProviderView } from "@fabric/contract";
import { nativeVmMinimumMiB } from "@fabric/contract/membership";
import type { GuestSize } from "./local.ts";
import type { Job } from "./jobs.ts";
import { localBaseline, median } from "./job-summary.ts";

export function preferSpan(jobs: readonly Job[], workload: string) {
  // History is ordered by start time. Overlapping jobs can finish in a different order.
  const matching = jobs.filter(job => job.workload === workload && job.finished !== undefined)
    .sort((a, b) => b.finished! - a.finished!);
  const here = (reason: string) => ({ distributed: false, reason });
  const latest = matching[0];
  if (latest?.state === "unknown" || latest?.state === "lost") {
    const uncertain = `The last matching job ended with status ${latest.state}. Check for side effects before retrying.`;
    return { ...here(uncertain + " Running locally."), uncertain };
  }
  const localMs = localBaseline(matching, workload);
  const spans = matching.filter(job => job.mode === "span");
  if (localMs === undefined) return here("No successful local history yet. Establishing a local baseline.");
  if (spans.length && spans[0]!.state !== "succeeded") return here("The last distributed run did not succeed. Use --distributed to try again.");
  if (!spans.length) return { distributed: true, reason: "A local result is available. Trying eligible child processes on the fleet for this invocation." };
  if (!(spans[0]!.distribution?.successfulRemoteProcesses ?? 0)) {
    return here("The last distributed run had no successful child processes on another provider.");
  }
  const elapsed = (job: Job) => job.finished! - job.started;
  const distributedMs = median(spans.filter(job => job.state === "succeeded" &&
    (job.distribution?.successfulRemoteProcesses ?? 0) > 0).slice(0, 5).map(elapsed));
  return { distributed: distributedMs < localMs, reason:
    `Recent successful runs including startup had medians of ${localMs} ms locally and ${distributedMs} ms distributed. The last span placed ${spans[0]!.remoteProcesses} processes remotely.` };
}

export function eligibleMembers(views: readonly ProviderView[], size: GuestSize, native: boolean) {
  return views.filter((view): view is ReadyProviderView => {
    if (view.state !== "ready") return false;
    const { architecture, backends } = view.capabilities;
    const canBootNative = architecture === "arm64" && backends.some(backend => backend.kind === "native-vm");
    const memory = size.memoryMiB ?? Math.min(2048, view.capabilities.limits.maxGuestMemoryMiB);
    if (native && (!canBootNative || !view.offer.roots || memory < nativeVmMinimumMiB)) return false;
    // An unpinned ARM64 member uses native admission unless the guest is too small.
    if (canBootNative && memory >= nativeVmMinimumMiB && view.capabilities.nativeAdmissionRefusal) return false;
    const backend = native ? "native-vm" : canBootNative ? undefined : "wasm";
    return !!placeFleetJob({ isolation: "guest", where: { kind: "any" }, command: "/bin/sh", args: [],
      ...size, ...(backend && { backend }) }, [view]);
  }).sort((a, b) => a.capabilities.name.localeCompare(b.capabilities.name) || a.capabilities.id.localeCompare(b.capabilities.id));
}

export async function automaticPlacement(
  jobs: readonly Job[], workload: string, size: GuestSize, native: boolean, architecture?: GuestArchitecture,
) {
  const choice = preferSpan(jobs, workload);
  if (!choice.distributed) return { reason: choice.reason };
  if (native && architecture !== undefined && architecture !== "arm64") {
    return { reason: `Running locally for ${guestPlatform(architecture)}. Native Span agents require an ARM64 guest.` };
  }
  const views = await placementProviders();
  if (!views) return { reason: "No local provider. Running locally. Use fabric init to start a fleet." };
  const eligible = eligibleMembers(views, size, native);
  if (eligible.length < 2) {
    return { reason: `Only ${eligible.length} of ${views.length} providers can admit this guest now. Running locally. See fabric status.` };
  }
  return spanPlacement(eligible, choice.reason);
}

async function placementProviders() {
  const { discoverMembership } = await import("./enrollment.ts");
  const membership = await discoverMembership().catch(error => {
    if (error.cause?.code !== "ENOENT" && error.cause?.code !== "ECONNREFUSED") throw error;
  });
  return membership?.registry.list();
}

function spanPlacement(eligible: readonly ReadyProviderView[], reason: string) {
  const members = eligible.map(({ capabilities: { name, id } }) => ({ name, id }));
  return { members, reason: reason + " Eligible providers: " + members.map(m => m.name).join(", ") + "." };
}

export async function automaticProjectPlacement(jobs: readonly Job[], workload: string, size: GuestSize,
  { native, architecture, allowSpan }: { native: boolean; architecture: GuestArchitecture | undefined; allowSpan: boolean },
  providers: () => Promise<readonly ProviderView[] | undefined> = placementProviders) {
  const choice = preferSpan(jobs, workload);
  const local = (reason: string) => ({ mode: "local" as const, reason });
  if ("uncertain" in choice) return local(choice.uncertain);
  const views = await providers();
  if (!views) return local("No local provider. Use fabric init to start a fleet.");
  if (allowSpan && choice.distributed && (!native || architecture === undefined || architecture === "arm64")) {
    const eligible = eligibleMembers(views, size, native);
    if (eligible.length >= 2) return { mode: "span" as const, ...spanPlacement(eligible, choice.reason) };
  }
  const candidates = views.filter((view): view is ReadyProviderView => {
    if (view.state !== "ready") return false;
    const memory = size.memoryMiB ?? Math.min(2048, view.capabilities.limits.maxGuestMemoryMiB);
    if (native && (!view.offer.roots || memory < nativeVmMinimumMiB)) return false;
    return memory < nativeVmMinimumMiB || !view.capabilities.nativeAdmissionRefusal ||
      !view.capabilities.backends.some(backend => backend.kind === "native-vm");
  });
  const fit = placeFleetJob({ isolation: "guest", where: { kind: "any" }, command: "/bin/sh", args: [], ...size,
    ...(native && { backend: "native-vm" }), ...(architecture && { architecture }) }, candidates);
  if (!fit) return local("No ready provider can admit this guest now. See fabric status.");
  return { mode: "fleet" as const, architecture: native ? fit.view.capabilities.architecture : undefined,
    reason: "The scheduler selects one ready provider with capacity for this job." };
}
