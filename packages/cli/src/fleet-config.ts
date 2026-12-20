import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { isIPv4 } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { decodeJsonText } from "@fabric/contract";
import { maxProviderLinks, membershipProviderId } from "@fabric/contract/membership";
import type { ProviderAddress } from "@fabric/contract/membership";
import type { LinkInterface } from "@fabric/contract/transports";
import { field, isRecord } from "@fabric/contract/wire";
import { privateRead } from "@fabric/provider/provider-identity";

export interface FleetSource {
  home: string;
  providers?: ReadonlySet<string>;
}

export function parseFleetConfig(home: string, value: unknown) {
  const sources: FleetSource[] = [{ home }];
  const names = new Map<string, string>();
  if (!isRecord(value) || Object.keys(value).some(k => k !== "homes" && k !== "tailnet")) {
    throw new Error("Expected homes and tailnet in fleets.json");
  }
  const { homes = [], tailnet = {} } = value;
  if (!Array.isArray(homes) || homes.length > 8) throw new Error("Expected up to eight additional Fabric homes");
  for (const source of homes) {
    const path = field(source, "home");
    const ids = field(source, "providers");
    if (typeof path !== "string" || !isAbsolute(path) || sources.some(s => resolve(s.home) === resolve(path)) ||
        Object.keys(source).some(key => key !== "home" && key !== "providers") ||
        !Array.isArray(ids) || !ids.length) throw new Error("Each extra Fabric home needs a unique absolute home and provider IDs");
    sources.push({ home: resolve(path), providers: new Set(ids.map(membershipProviderId)) });
  }
  if (!isRecord(tailnet)) throw new Error("Expected a tailnet map from provider IDs to host names");
  for (const [id, name] of Object.entries(tailnet)) {
    if (typeof name !== "string" || !name.trim()) throw new Error("Expected a Tailscale host name");
    names.set(membershipProviderId(id), name.toLowerCase().replace(/\.$/, ""));
  }
  return { sources, names };
}

export async function fleetConfig(home: string) {
  const file = join(home, "fleets.json");
  const bytes = await privateRead(file).catch(error => {
    if (field(error, "code") !== "ENOENT") throw error;
  });
  if (!bytes) return parseFleetConfig(home, {});
  const parsed = decodeJsonText(bytes.toString());
  if (!parsed.ok) throw new Error(`Invalid fleets.json: ${parsed.error.message}`);
  return parseFleetConfig(home, parsed.value);
}

export async function fleetSources(home: string): Promise<FleetSource[]> {
  return process.env.FABRIC_HOME ? [{ home }] : (await fleetConfig(home)).sources;
}

export function isTailAddress(ip: unknown): ip is string {
  return typeof ip === "string" && isIPv4(ip) && /^100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./.test(ip);
}

function tailAddress(ips: unknown) {
  return Array.isArray(ips) ? ips.find(isTailAddress) : undefined;
}

export function tailInventory(status: unknown) {
  const self = tailAddress(field(status, "TailscaleIPs"));
  const peers = field(status, "Peer");
  if (!self || field(status, "BackendState") !== "Running" || !peers || typeof peers !== "object") return;
  const addresses = new Map<string, string | undefined>();
  for (const peer of Object.values(peers)) {
    const ip = tailAddress(field(peer, "TailscaleIPs"));
    if (!ip || ip === self || field(peer, "Online") !== true) continue;
    for (const key of ["HostName", "DNSName"]) {
      const name = field(peer, key);
      if (typeof name !== "string" || !name) continue;
      const host = name.toLowerCase().replace(/\.$/, "");
      addresses.set(host, addresses.has(host) && addresses.get(host) !== ip ? undefined : ip);
    }
  }
  return { self, addresses };
}

export async function tailscale() {
  const cli = ["/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale", "/usr/bin/tailscale",
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale"].find(path => existsSync(path));
  if (!cli) return;
  try {
    const { stdout } = await promisify(execFile)(cli, ["status", "--json"], { timeout: 1200, maxBuffer: 4 << 20 });
    const parsed = decodeJsonText(stdout, { maxBytes: 4 << 20, maxNodes: 4 << 20 });
    if (parsed.ok) return tailInventory(parsed.value);
  } catch { return; }
}

export function routeLinks(local: readonly LinkInterface[], names: ReadonlyMap<string, string>, inventory?: ReturnType<typeof tailInventory>) {
  const links = inventory && !local.some(link => link.address === inventory.self && link.prefix === 10)
    ? [...local, { address: inventory.self, prefix: 10, mbps: null }] : local;
  function route<T extends ProviderAddress>(peer: T): T {
    const ip = inventory?.addresses.get(names.get(peer.id) ?? "");
    if (!ip) return peer;
    const endpoint = new URL(peer.url);
    endpoint.hostname = ip;
    const url = endpoint.origin;
    if (url === peer.url || peer.links?.some(link => link.url === url)) return peer;
    return { ...peer, links: [...(peer.links ?? []).slice(0, maxProviderLinks - 1), { url, prefix: 10, mbps: null }] };
  }
  return { links, route };
}

export async function enrollmentRoutes(home: string, local: readonly LinkInterface[]) {
  const { names } = await fleetConfig(home);
  return routeLinks(local, names, names.size ? await tailscale() : undefined);
}
