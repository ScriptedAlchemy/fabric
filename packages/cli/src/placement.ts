import { placeFleetJob } from "@fabric/client/provider-pool";
import { guestPlatform } from "@fabric/contract";
import type { GuestArchitecture, ProviderView, ReadyProviderView } from "@fabric/contract";
import { nativeVmMinimumMiB } from "@fabric/contract/membership";
import type { GuestSize } from "./local.ts";
import type { Job } from "./jobs.ts";
import { localBaseline, median } from "./job-summary.ts";
import { spanWidth } from "./span-width.ts";

type Choice = { distributed: false; reason: string; uncertain?: string }
  | { distributed: true; reason: string; width?: number };

export function preferSpan(jobs: readonly Job[], workload: string): Choice {
  return spanChoices(jobs, workload)(Infinity);
}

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
  const legacy: number[] = [];
  const latestWidth = spanWidth(lastSpan);
  let sinceFirstSample = 0;
  for (const job of matching.toReversed()) {
    const elapsed = job.finished! - job.started;
    if (job.state !== "succeeded" || !Number.isFinite(elapsed) || elapsed <= 0) continue;
    if (job.mode === "local") sinceFirstSample++;
    if (job.mode !== "span" || (job.distribution?.successfulRemoteProcesses ?? 0) <= 0) continue;
    const width = job === lastSpan ? latestWidth : spanWidth(job);
    if (width === undefined) {
      if (job.receipt === undefined) legacy.push(elapsed);
      continue;
    }
    const samples = widths.get(width);
    if (samples) {
      samples.push(elapsed);
      sinceFirstSample++;
    } else {
      widths.set(width, [elapsed]);
      sinceFirstSample = 0;
    }
  }

  if (!widths.size) {
    if (!legacy.length) return () => here("No verified distributed timing. Use --distributed to try again.");
    const distributedMs = median(legacy.slice(-5));
    return () => ({ distributed: distributedMs < localMs, reason:
      `Recent successful runs including startup had medians of ${localMs} ms locally and ${distributedMs} ms distributed. The last span placed ${lastSpan.remoteProcesses} processes remotely.` });
  }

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
  providers: () => Promise<readonly ProviderView[] | undefined> = placementProviders,
) {
  const choose = spanChoices(jobs, workload);
  const choice = choose(Infinity);
  if (!choice.distributed) return { reason: choice.reason };
  if (native && architecture !== undefined && architecture !== "arm64") {
    return { reason: `Running locally for ${guestPlatform(architecture)}. Native Span agents require an ARM64 guest.` };
  }
  const views = await providers();
  if (!views) return { reason: "No local provider. Running locally. Use fabric init to start a fleet." };
  const eligible = eligibleMembers(views, size, native);
  if (eligible.length < 2) {
    return { reason: `Only ${eligible.length} of ${views.length} providers can admit this guest now. Running locally. See fabric status.` };
  }
  const actual = choose(eligible.length);
  return actual.distributed ? spanPlacement(eligible, actual) : { reason: actual.reason };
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
  return { members, reason: reason + " Eligible providers: " + members.map(m => m.name).join(", ") + "." };
}

export async function automaticProjectPlacement(jobs: readonly Job[], workload: string, size: GuestSize,
  { native, architecture, allowSpan }: { native: boolean; architecture: GuestArchitecture | undefined; allowSpan: boolean },
  providers: () => Promise<readonly ProviderView[] | undefined> = placementProviders) {
  const choose = spanChoices(jobs, workload);
  const choice = choose(Infinity);
  const local = (reason: string) => ({ mode: "local" as const, reason });
  if (!choice.distributed && choice.uncertain) return local(choice.uncertain);
  const views = await providers();
  if (!views) return local("No local provider. Use fabric init to start a fleet.");
  if (allowSpan && choice.distributed && (!native || architecture === undefined || architecture === "arm64")) {
    const eligible = eligibleMembers(views, size, native);
    const actual = choose(eligible.length);
    if (eligible.length >= 2 && actual.distributed) return { mode: "span" as const, ...spanPlacement(eligible, actual) };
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
