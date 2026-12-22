import { providerIdentity } from "@fabric/client/discovery-registry";
import { evaluateGuest } from "@fabric/client/provider-pool";
import type { GuestArchitecture } from "@fabric/contract";
import { fleetMembers } from "./fleet-selection.ts";
import type { FleetMember } from "./fleet-selection.ts";
import type { FleetSource } from "./fleet-config.ts";
import { spanMemberSize } from "./placement.ts";
import { namedReadyProvider } from "./provider-names.ts";
import { avoids } from "./requirements.ts";
import type { Requirements } from "./requirements.ts";
import type { RequestedGuest } from "./run.ts";
import type { ProviderPlan } from "./sdk-task-plan.ts";
import { UsageError } from "./usage.ts";

interface LiveRequest {
  request: RequestedGuest;
  image: string | undefined;
  architecture: GuestArchitecture | undefined;
  needs: Requirements | undefined;
  names: readonly string[];
  primaryOnly: boolean;
  distributed: boolean;
  span: boolean;
}

export function planProviders(providers: readonly FleetMember[], primary: string,
  { request, image, architecture, needs, names, primaryOnly, distributed, span }: LiveRequest, now = Date.now()): ProviderPlan[] {
  const views = providers.map(member => member.view);
  const selected = names.length ? names.map(name => {
    const matches = providers.filter(({ view }) => {
      const { id, name: label } = providerIdentity(view);
      return id === name || label === name;
    });
    if (matches.length === 1) return matches[0]!;
    const view = namedReadyProvider(views, name);
    return matches.find(member => member.view === view)!;
  }) : providers;
  if (new Set(selected).size !== selected.length) throw new UsageError("Select each Span provider once.");

  const needsRoot = image !== undefined || request.root !== undefined;
  const native = needsRoot || span || needs?.backend === "native-vm";
  const ready = selected.flatMap(({ view }) => view.state === "ready" ? [view] : []);
  const size = distributed && names.length ? spanMemberSize(request.size, ready, needsRoot) : request.size;
  return selected.map(({ home, view }): ProviderPlan => {
    const { id, name } = providerIdentity(view);
    if (view.state !== "ready") return { id, name, verdict: "unknown", why: view.why };
    const source = { id, name, sampledAt: view.offer.at };
    if (Math.abs(now - source.sampledAt) > 60_000) {
      return { ...source, verdict: "unknown", why: "The provider sample is stale or its clock disagrees." };
    }
    const { capabilities, offer } = view;
    if (primaryOnly && home !== primary) {
      return { ...source, verdict: "incompatible", why: "This request needs the primary enrollment for project files, mounts or direct networking." };
    }
    if (needs && avoids(needs, capabilities)) {
      return { ...source, verdict: "incompatible", why: "The request leaves out this provider." };
    }
    if (needs?.platform && needs.platform !== capabilities.platform) {
      return { ...source, verdict: "incompatible", why: `Requires a ${needs.platform} host.` };
    }
    if (distributed && native && capabilities.architecture !== "arm64") {
      return { ...source, verdict: "incompatible", why: "The native Span agent requires a linux/arm64 guest." };
    }
    const backend = native ? "native-vm" : distributed && capabilities.architecture !== "arm64" ? "wasm" : needs?.backend;
    return { ...source, ...evaluateGuest({ ...size, network: request.network, architecture, backend, needsRoot, timeoutMs: request.timeoutMs }, view, !distributed) };
  });
}

export async function livePlan(sources: readonly FleetSource[], options: LiveRequest, signal: AbortSignal) {
  signal.throwIfAborted();
  const { providers, warnings } = await fleetMembers(sources);
  signal.throwIfAborted();
  const eligibility = providers.length ? planProviders(providers, sources[0]!.home, options) : [];
  return { eligibility, warnings };
}
