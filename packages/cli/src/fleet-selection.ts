import { stat } from "node:fs/promises";
import { providerIdentity } from "@fabric/client/discovery-registry";
import { placeFleetJob } from "@fabric/client/provider-pool";
import type { GuestArchitecture, ProviderView, ReadyProviderView } from "@fabric/contract";
import { frameTimeMs } from "@fabric/contract/transports";
import { discoverMembership } from "./enrollment.ts";
import { fleetSources } from "./fleet-config.ts";
import type { FleetSource } from "./fleet-config.ts";
import { hasRootCapacity } from "./placement.ts";
import { median } from "./job-summary.ts";
import type { Job } from "./jobs.ts";
import type { GuestSize } from "./local.ts";
import { matchesRequirements } from "./requirements.ts";
import type { Requirements } from "./requirements.ts";
import { UsageError } from "./usage.ts";
import { namedReadyProvider } from "./provider-names.ts";

export interface FleetMember {
  home: string;
  fabric: string;
  refreshMs: number;
  view: ProviderView;
  route?: { origin: string; responseMs: number; mbps: number | null };
}

export function uniqueMembers(pools: readonly FleetMember[][]) {
  const selected = new Map<string, FleetMember>();
  for (const pool of pools) {
    for (const member of pool) {
      const { id } = providerIdentity(member.view);
      const seen = selected.get(id);
      if (!seen || (seen.view.state !== "ready" && member.view.state === "ready")) selected.set(id, member);
    }
  }
  return [...selected.values()];
}

export type Membership = Awaited<ReturnType<typeof discoverMembership>>;

/**
 * The providers of every configured home, each counted once. fabric status and fabric ls both list these, so they
 * agree on which providers exist. Each home's membership stays available for its routes.
 */
export async function fleetMembers(sources: readonly FleetSource[], discover: (home: string) => Promise<Membership> = discoverMembership) {
  const warnings: string[] = [];
  const memberships = new Map<string, Membership>();
  const pools = await Promise.all(sources.map(async ({ home, providers }): Promise<FleetMember[]> => {
    try {
      const membership = await discover(home);
      memberships.set(home, membership);
      const { registry, enrollment, refreshMs } = membership;
      const members: FleetMember[] = [];
      for (const view of registry.list()) {
        const { id } = providerIdentity(view);
        if (providers && !providers.has(id)) continue;
        const route = registry.route(id);
        members.push({ home, fabric: enrollment.fabricName, refreshMs, view, ...(route && { route }) });
      }
      if (!members.length) warnings.push(`No enrolled providers available from ${enrollment.fabricName}.`);
      return members;
    } catch (error) {
      warnings.push(`Discovery failed for Fabric home ${home} · ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }));
  return { providers: uniqueMembers(pools), warnings, memberships };
}

export async function configuredFleet(home: string, discover?: (home: string) => Promise<Membership>) {
  const sources = await fleetSources(home);
  if (sources.length > 1) return fleetMembers(sources, discover);
}

interface Selection {
  size: GuestSize;
  target?: string | undefined;
  architecture?: GuestArchitecture | undefined;
  needs?: Requirements | undefined;
  native: boolean;
  transferBytes: number;
  primaryOnly: boolean;
  execMs?: number | undefined;
}

export function typicalExecMs(jobs: readonly Job[], workload: string) {
  const recent = jobs.flatMap(({ workload: key, mode, state, finished, resources }) => {
    if (key !== workload || mode !== "fleet" || state !== "succeeded" || finished === undefined || resources?.length !== 1) return [];
    const ms = resources[0]?.execMs;
    return ms === undefined ? [] : [{ finished, ms }];
  }).sort((a, b) => b.finished - a.finished).slice(0, 5);
  return recent.length ? median(recent.map(run => run.ms)) : undefined;
}

export function chooseFleet(members: readonly FleetMember[], primary: string, job: Selection) {
  const ready = members.filter((member): member is FleetMember & { view: ReadyProviderView } => member.view.state === "ready");
  if (job.target) {
    const { id } = namedReadyProvider(members.map(member => member.view), job.target).capabilities;
    const match = ready.find(member => member.view.capabilities.id === id)!;
    if (match.home !== primary && job.primaryOnly) {
      throw new UsageError("An additional fleet accepts isolated jobs without live mounts. Use --no-project and stream files with --stdin.");
    }
    return match;
  }
  if (job.primaryOnly) return;
  const frames = Math.ceil(job.transferBytes / (1 << 20));
  const ranked = ready.flatMap(member => {
    const { view, route } = member;
    const { capabilities, offer } = view;
    if (job.needs && !matchesRequirements(job.needs, capabilities)) return [];
    const backend = job.native ? "native-vm" : job.needs?.backend;
    if (job.native && !hasRootCapacity(view, job.size)) return [];
    const fit = placeFleetJob({ where: { kind: "any" }, ...job.size, backend, architecture: job.architecture }, [view]);
    if (!fit) return [];
    const busy = (offer.hostCpuPercent ?? 50) / 100;
    const minimumHostCores = Math.max(offer.freeCores, capabilities.limits.cores);
    const idle = Math.max(0.1, Math.min(offer.freeCores, minimumHostCores * (1 - busy)));
    const slowdown = (job.execMs ?? 100) * Math.max(0, fit.cpus / idle - 1);
    const response = route?.responseMs ?? 100;
    const selectionAndAdmissionMs = 2 * member.refreshMs;
    const transport = response + frames * frameTimeMs(response / 3, route?.mbps ?? null);
    return [{ member, cost: selectionAndAdmissionMs + transport + slowdown }];
  });
  return ranked.sort((a, b) => a.cost - b.cost)[0]?.member;
}

export async function selectSubmission(sources: readonly FleetSource[], request: Omit<Selection, "transferBytes"> & {
  root: string | undefined; stdin: boolean;
}, signal: AbortSignal) {
  if (request.primaryOnly && !request.target) return;
  const { providers, warnings } = await fleetMembers(sources);
  signal.throwIfAborted();
  const bytes = request.root ? (await stat(request.root)).size : request.native || request.stdin ? 1 << 20 : 0;
  const winner = chooseFleet(providers, sources[0]!.home, { ...request, transferBytes: bytes });
  if (!winner && !providers.length) throw new UsageError(warnings.join(" ") || "No running Fabric provider.");
  if (!winner) return;
  const { name, id } = winner.view.capabilities;
  return { home: winner.home, id, reason: `${name} in ${winner.fabric} · ${request.target ? "explicit selection" : "capacity, CPU contention, expected execution time and network cost"}` };
}
