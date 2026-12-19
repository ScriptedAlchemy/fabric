import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { ProviderCapabilities, ProviderView } from "@fabric/contract";
import { MembershipHttpError } from "@fabric/contract/membership-tls";
import { fabricHome } from "@fabric/provider/provider-identity";
import { savedState } from "@fabric/provider/saved-state";
import { fleetConfig } from "./fleet-config.ts";
import { fleetMembers } from "./fleet-selection.ts";
import { discoverMembership } from "./enrollment.ts";
import type { ServiceLayout } from "./service.ts";

export function machineStatus(view: ProviderView) {
  if (view.state !== "ready") return {
    name: view.name, id: view.id, state: view.state, why: view.why,
    fix: view.fix ?? "Check fabric service status on that machine and connectivity to its advertised address.",
  };
  const { capabilities: c, offer } = view;
  return {
    name: c.name, id: c.id, host: c.host, state: view.state, version: c.release.version, architecture: c.architecture, platform: c.platform,
    backends: c.backends.map(backend => backend.kind), unavailable: c.unavailable, workspaces: c.workspaces,
    publishedReleases: c.publishedReleases ?? [],
    ...(c.nativeAdmissionRefusal && { nativeAdmissionRefusal: c.nativeAdmissionRefusal }),
    ...(c.directNetworking === true && { directNetworking: true }),
    ...(c.nativeNetworkRefusal && { nativeNetworkRefusal: c.nativeNetworkRefusal }),
    hostCpuPercent: offer.hostCpuPercent, cores: c.limits.cores, freeCores: offer.freeCores, slots: c.limits.capacitySlots, freeSlots: offer.freeSlots,
    freeMemoryMiB: offer.freeMemoryMiB, freeGuestBudgetMiB: offer.freeGuestBudgetMiB,
    maxGuestMemoryMiB: c.limits.maxGuestMemoryMiB, maxSeconds: c.limits.maxSeconds, sampledAt: offer.at,
  };
}

type MachineRow = ReturnType<typeof machineStatus>;

/**
 * The physical machines behind the listed providers. Providers that report one host digest run on one machine,
 * whichever fabric enrolled them, and it counts once. Each of them offers the same hardware, so the machine's offer is
 * its largest one, from the provider listed first. An unreachable provider reports no host and counts on its own.
 */
export function machineHosts(machines: readonly MachineRow[]) {
  const hosts = new Map<string, MachineRow[]>();
  for (const machine of machines) {
    const key = machine.state === "ready" ? machine.host : machine.id;
    hosts.set(key, [...hosts.get(key) ?? [], machine]);
  }
  const rank = (m: MachineRow) => m.state !== "ready" ? [0, 0, 0] : [m.backends.length ? 1 : 0, m.freeCores, m.freeMemoryMiB];
  const before = (a: MachineRow, b: MachineRow) => {
    const [x, y] = [rank(a), rank(b)];
    const i = x.findIndex((value, index) => value !== y[index]);
    return i < 0 ? a.name.localeCompare(b.name) : y[i]! - x[i]!;
  };
  return [...hosts].map(([host, rows]) => ({ host, providers: rows.sort(before).map(m => m.id) }));
}

async function stoppedMessage(home: string, layout?: ServiceLayout) {
  if (layout) {
    const { existingService, serviceRecovery } = await import("./service.ts");
    const record = await existingService(layout).catch(error => error instanceof Error ? error.message : String(error));
    if (typeof record === "string") return record;
    if (record) {
      if (record.home !== home) return `The service uses FABRIC_HOME ${record.home}. Check your FABRIC_HOME and run fabric service status.`;
      return serviceRecovery(layout);
    }
  }
  const member = existsSync(join(home, savedState.enrollment.file));
  const seed = existsSync(join(home, savedState.authority.file));
  if (seed && member) return "This Fabric home contains both seed and member state. Check FABRIC_HOME before starting a provider.";
  if (member) return "This machine has a saved membership. Run fabric join to resume it without an invite, or retry fabric add HOST from the seed.";
  if (seed) return "This machine has a saved fabric. Run fabric init to start the seed again.";
  return "Run fabric init for a new fabric or fabric add --available to join one.";
}

export async function status(home = fabricHome(), layout?: ServiceLayout): Promise<{
  name: string | null;
  machines: MachineRow[];
  hosts: ReturnType<typeof machineHosts>;
  message?: string;
}> {
  try {
    const { registry, enrollment } = await discoverMembership(home);
    const machines = registry.list().map(machineStatus).sort((a, b) => a.name.localeCompare(b.name));
    return { name: enrollment.fabricName, machines, hosts: machineHosts(machines) };
  } catch (error) {
    if (error instanceof MembershipHttpError && error.status === 503) {
      return { name: null, machines: [], hosts: [], message: "The provider is starting or unavailable. Retry fabric status or check fabric service logs." };
    }
    if (!(error instanceof Error && error.message.startsWith("No running Fabric provider at ") && error.cause instanceof Error &&
      "code" in error.cause && (error.cause.code === "ENOENT" || error.cause.code === "ECONNREFUSED"))) throw error;
    return { name: null, machines: [], hosts: [], message: `No running provider. ${await stoppedMessage(home, layout)}` };
  }
}

export function capacitySummary(m: { freeCores: number; cores: number }) {
  return `${m.freeCores} CPUs free · up to ${m.cores} vCPUs per guest`;
}

export function publishedCapabilitySummary(machine: Pick<ProviderCapabilities, "publishedReleases">) {
  const contracts = new Set<string>();
  for (const release of machine.publishedReleases ?? []) {
    for (const [name, capability] of Object.entries(release.capabilities)) {
      if (capability) contracts.add(`${name}@${capability.contract}`);
    }
  }
  return [...contracts].sort().join(", ");
}

export async function configuredFleet(home: string, discover?: Parameters<typeof fleetMembers>[1]) {
  const sources = process.env.FABRIC_HOME ? [] : (await fleetConfig(home)).sources;
  if (sources.length >= 2) return fleetMembers(sources, discover);
}

/** The machines fabric status lists for a fleet of several homes. */
export function fleetMachines({ providers }: Pick<NonNullable<Awaited<ReturnType<typeof configuredFleet>>>, "providers">) {
  return providers.map(({ view, fabric, route }) => ({ ...machineStatus(view), fabric, ...(route && { route }) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function commandStatus(layout?: ServiceLayout) {
  const home = fabricHome();
  const fleet = await configuredFleet(home);
  if (!fleet) return status(home, layout);
  const { providers, warnings } = fleet;
  const names = [...new Set(providers.map(m => m.fabric))];
  const machines = fleetMachines(fleet);
  return { name: names.join(" + ") || null, machines, hosts: machineHosts(machines), warnings, message: warnings.join(" ") };
}

export async function statusCommand(args: string[], activeJobs = false) {
  const { values } = parseArgs({ args, options: { json: { type: "boolean" } } });
  const layout = process.platform === "linux" || process.platform === "darwin" ? (await import("./service.ts")).serviceLayout() : undefined;
  const result = await commandStatus(layout);
  if (values.json) console.log(JSON.stringify(result));
  else if (!result.name) console.log(activeJobs ? "Fleet capacity unavailable · showing active jobs from this machine" : result.message);
  else {
    const machines = new Map<string, (typeof result.machines)[number]>(result.machines.map(m => [m.id, m]));
    console.log(`${result.name} · ${result.hosts.length} machine${result.hosts.length === 1 ? "" : "s"} · available guest capacity`);
    if ("warnings" in result) for (const message of result.warnings) console.error("fabric:", message);
    for (const host of result.hosts) {
      const [m, ...others] = host.providers.map(id => machines.get(id)!);
      if (!m) continue;
      if (m.state !== "ready") console.log(m.name, m.state, m.why, m.fix ?? "");
      else {
        const source = "fabric" in m ? [m.fabric, m.route?.origin ?? ""] : [];
        console.log(m.name, ...source, m.architecture, m.backends.join(", "), capacitySummary(m),
          `${m.freeMemoryMiB} MiB free`, `${m.freeSlots}/${m.slots} slots free · ${m.maxSeconds}s job limit` +
          ` · host ${m.platform === "darwin" ? "macos" : m.platform} · Fabric ${m.version}` +
          (m.directNetworking ? " · direct network approved" : "") +
          (m.hostCpuPercent === undefined ? "" : ` · host CPU ${m.hostCpuPercent}% busy`));
        for (const capability of m.unavailable) console.log(" ", capability.kind, capability.why, capability.fix ?? "");
        if (m.nativeNetworkRefusal) console.log("  Native direct networking blocked ·", m.nativeNetworkRefusal);
        if (m.nativeAdmissionRefusal) console.log("  Native jobs blocked ·", m.nativeAdmissionRefusal);
        if (m.workspaces.length) console.log("  Trusted host workspaces ·", m.workspaces.join(", "));
        const capabilities = publishedCapabilitySummary(m);
        if (capabilities) console.log("  Published capabilities ·", capabilities);
        const also = others.map(other => "fabric" in other ? `${other.name} in ${other.fabric}` : other.name);
        if (also.length) console.log("  Same machine, counted once · also enrolled as", also.join(", "));
      }
    }
  }
  return 0;
}

export async function discoverCommand(args: string[], browse?: typeof import("@fabric/client/discovery-announcement").browseProviders) {
  const { values } = parseArgs({ args, options: { json: { type: "boolean" } } });
  const nearby = browse ?? (await import("./setup-discovery.ts")).browseAvailable;
  const sources = browse || process.env.FABRIC_HOME ? [{ home: fabricHome() }] : (await fleetConfig(fabricHome())).sources;
  const [announcements, enrolled] = await Promise.all([
    nearby().then(addresses => ({ addresses, error: undefined }), error => ({ addresses: [], error })),
    browse ? undefined : fleetMembers(sources),
  ]);
  const known = new Map<string, { id: string; origin: string; name: string; fabric: string }>();
  for (const { view, route, fabric } of enrolled?.providers ?? []) {
    if (view.state !== "ready" || !route) continue;
    const { id, name } = view.capabilities;
    known.set(id, { id, name, fabric, origin: route.origin });
  }
  if (announcements.error && !known.size) throw announcements.error;
  const candidates = [
    ...known.values(),
    ...announcements.addresses.filter(p => !known.has(p.id)).map(({ id, url }) => ({ id, origin: url })),
  ].sort((a, b) => a.id.localeCompare(b.id));
  if (values.json) console.log(JSON.stringify(candidates));
  else if (!candidates.length) console.log("No announcements received. Run fabric add --available on a new machine or use fabric add HOST.");
  else {
    if (known.size) console.log("Enrolled providers · authenticated routes");
    for (const peer of known.values()) console.log(peer.name, peer.fabric, peer.origin, peer.id);
    if (known.size < candidates.length) {
      console.log("Nearby announcements · verify the provider ID on the other machine before pairing");
      for (const candidate of candidates) if (!known.has(candidate.id)) console.log(candidate.origin, "· fabric add --nearby", candidate.id);
      console.log("Run the matching command for a waiting machine. See fabric status for enrolled capacity.");
    }
  }
  return 0;
}
