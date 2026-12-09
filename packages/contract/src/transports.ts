import { readFileSync } from "node:fs";
import { connect, isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import type { ProviderAddress, ProviderLink, RoceProbe } from "./membership.ts";

export type LinkInterface = Omit<ProviderLink, "url" | "roceProbe"> & { readonly address: string };

type Path = { readonly local?: string; readonly remote: string; readonly url: string; readonly mbps: number | null };
export type TransportCandidate = Path & ({ readonly kind: "tcp"; readonly main: boolean }
  | { readonly kind: "rocev2"; readonly local: string; readonly device: string; readonly probe?: RoceProbe });
/** A sampled candidate carries its round trip and the frame time that ranks it. */
export type MeasuredTransport = TransportCandidate & { readonly rttMs?: number; readonly frameMs?: number };
export type TransportProbe = (candidate: TransportCandidate, signal: AbortSignal) => Promise<number | undefined>;

export function interfaceSpeedMbps(name: string) {
  if (process.platform !== "linux") return undefined;
  try {
    const speed = Number(readFileSync(`/sys/class/net/${name}/speed`, "utf8"));
    return Number.isSafeInteger(speed) && speed > 0 ? speed : undefined;
  } catch {
    return undefined;
  }
}

export function hostLinks(interfaces = networkInterfaces(), speed = interfaceSpeedMbps): LinkInterface[] {
  return Object.entries(interfaces).flatMap(([name, entries]) => (entries ?? []).flatMap(entry => {
    if (entry.family !== "IPv4" || !entry.cidr) return [];
    const prefix = Number(entry.cidr.split("/")[1]);
    return prefix ? [{ address: entry.address, prefix, mbps: speed(name) ?? null }] : [];
  }));
}

function ipv4Number(address: string) {
  return address.split(".").reduce((value, octet) => (value << 8) | Number(octet), 0);
}

export function sharesIpv4Subnet(local: Pick<LinkInterface, "address" | "prefix">, remote: string, prefix = local.prefix) {
  if (prefix < 1 || !isIPv4(remote)) return false;
  const mask = -1 << (32 - prefix);
  return (ipv4Number(local.address) & mask) === (ipv4Number(remote) & mask);
}

const hostname = (url: string) => new URL(url).hostname.replace(/^\[|\]$/g, "");
export function declaredLinks(provider: ProviderAddress | undefined): LinkInterface[] {
  return provider?.links?.map(({ url, roceProbe: _probe, ...link }) => ({ ...link, address: hostname(url) })) ?? [];
}

const bottleneck = (a: number | null, b: number | null) => a === null ? b : b === null ? a : Math.min(a, b);
const priority = (candidate: TransportCandidate) => candidate.kind === "rocev2" ? 0 : candidate.main ? 2 : 1;

export function transportCandidates(local: readonly LinkInterface[], peer: ProviderAddress): TransportCandidate[] {
  const paths: TransportCandidate[] = [];
  for (const link of peer.links ?? []) {
    const remote = hostname(link.url);
    for (const own of local) {
      if (!sharesIpv4Subnet(own, remote, Math.max(own.prefix, link.prefix))) continue;
      const path = { local: own.address, remote, url: link.url, mbps: bottleneck(own.mbps, link.mbps) };
      if (own.address !== remote && own.roce && link.roce) paths.push({ ...path, kind: "rocev2", device: own.roce, ...(link.roceProbe && { probe: link.roceProbe }) });
      if (link.url !== peer.url) paths.push({ ...path, kind: "tcp", main: false });
    }
  }
  paths.push({ kind: "tcp", main: true, remote: hostname(peer.url), url: peer.url, mbps: peer.links?.find(link => link.url === peer.url)?.mbps ?? null });
  return paths.sort((a, b) => priority(a) - priority(b) || (b.mbps ?? 0) - (a.mbps ?? 0) || a.url.localeCompare(b.url));
}

export interface TransportSelection {
  readonly candidates: readonly MeasuredTransport[];
  readonly probeWaitMs: number;
}

type Selection = { current: Promise<TransportSelection> };
type TransportKind = TransportCandidate["kind"];
const cache = new Map<string, Partial<Record<TransportKind, Selection>>>();
const cacheLimit = 256;
export const transportProbeBudgetMs = 4;
const delayedProbeMs = 75;

function cacheKey(local: readonly LinkInterface[], peer: ProviderAddress) {
  return JSON.stringify([peer.id, peer.url, peer.links, local.map(({ address, prefix, mbps, roce }) => [address, prefix, mbps, roce])]);
}

export function invalidateTransportSelection(local: readonly LinkInterface[], peer: ProviderAddress, kind?: TransportKind) {
  const key = cacheKey(local, peer);
  if (kind === undefined) cache.delete(key);
  else {
    const selections = cache.get(key);
    if (selections) delete selections[kind];
  }
}

function handshake(candidate: TransportCandidate, port: number, signal: AbortSignal): Promise<number | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  const started = performance.now();
  return new Promise(resolve => {
    const socket = connect({ host: candidate.remote, port, localAddress: candidate.local });
    const finish = (rtt?: number) => {
      socket.destroy();
      signal.removeEventListener("abort", abort);
      resolve(rtt);
    };
    const abort = () => finish();
    signal.addEventListener("abort", abort, { once: true });
    socket.once("error", abort);
    socket.once("connect", () => finish(performance.now() - started));
  });
}

export const tcpRoundTripSamples = 3;

/**
 * The shortest of a few connection handshakes. One handshake also counts the time its reply waited for the event loop:
 * on 2026-12-08 the first handshake on a 0.1 ms path read 8.9 ms while the process was starting its RoCEv2 probe.
 */
export async function tcpRoundTrip(candidate: TransportCandidate, signal: AbortSignal): Promise<number | undefined> {
  if (candidate.kind !== "tcp" || !isIPv4(candidate.remote)) return undefined;
  const port = Number(new URL(candidate.url).port || 443);
  let shortest: number | undefined;
  for (let sample = 0; sample < tcpRoundTripSamples; sample++) {
    const rtt = await handshake(candidate, port, signal);
    if (rtt === undefined) break;
    shortest = Math.min(shortest ?? rtt, rtt);
  }
  return shortest;
}

// File data and root stripes travel in 1 MiB frames on every transport.
const frameBits = 8 * (1 << 20);
// A link whose speed the host cannot read gets no credit for capacity.
const unknownMbps = 1_000;

/**
 * Estimated time to carry one 1 MiB frame: the round trip plus the frame at the link's declared speed.
 * A round trip alone cannot order two links on one switch or one desk. Their samples differ by less than
 * the sample's own error, and the links differ by their capacity.
 */
export function frameTimeMs(rttMs: number, mbps: number | null) {
  return rttMs + frameBits / ((mbps ?? unknownMbps) * 1_000);
}

function rank(candidates: TransportCandidate[], measured: Map<TransportCandidate, number>): MeasuredTransport[] {
  return candidates.map(candidate => {
    const rttMs = measured.get(candidate);
    return { ...candidate, ...(rttMs !== undefined && { rttMs, frameMs: frameTimeMs(rttMs, candidate.mbps) }) };
  }).sort((a, b) => (a.frameMs ?? Infinity) - (b.frameMs ?? Infinity));
}

function startSelection(candidates: TransportCandidate[], probe: TransportProbe, started: number): Selection {
  if (candidates.length === 0 || (candidates.length === 1 && candidates[0]?.kind === "tcp" && candidates[0].main)) {
    return { current: Promise.resolve({ candidates, probeWaitMs: 0 }) };
  }
  const controller = new AbortController();
  const measured = new Map<TransportCandidate, number>();
  const first = Promise.withResolvers<TransportSelection>();
  const selection = { current: first.promise };
  let probeWaitMs: number | undefined;
  function finish() {
    const firstResult = probeWaitMs === undefined;
    probeWaitMs ??= performance.now() - started;
    const result = { candidates: rank(candidates, measured), probeWaitMs };
    if (firstResult) first.resolve(result);
    selection.current = Promise.resolve(result);
  }
  const early = setTimeout(finish, Math.max(0, transportProbeBudgetMs - (performance.now() - started)));
  const late = setTimeout(() => controller.abort(), delayedProbeMs);
  late.unref();
  void Promise.allSettled(candidates.map(async candidate => {
    const rtt = await probe(candidate, controller.signal);
    if (!controller.signal.aborted && rtt !== undefined && Number.isFinite(rtt) && rtt >= 0) {
      measured.set(candidate, rtt);
      if (probeWaitMs !== undefined) finish();
    }
  })).then(() => {
    if (probeWaitMs === undefined) finish();
    clearTimeout(early);
    clearTimeout(late);
  });
  return selection;
}

export function selectTransports(local: readonly LinkInterface[], peer: ProviderAddress, {
  kind, probe = tcpRoundTrip,
}: { kind?: TransportKind; probe?: TransportProbe } = {}): Promise<TransportSelection> {
  const started = performance.now();
  const key = cacheKey(local, peer);
  let selections = cache.get(key);
  if (!selections) {
    if (cache.size >= cacheLimit) {
      const first = cache.keys().next().value;
      if (first !== undefined) cache.delete(first);
    }
    selections = {};
    cache.set(key, selections);
  }
  const entry = selections;
  let paths: TransportCandidate[] | undefined;
  function select(transport: TransportKind) {
    const known = entry[transport];
    if (known) return known.current;
    paths ??= transportCandidates(local, peer);
    const created = startSelection(paths.filter(candidate => candidate.kind === transport), probe, started);
    entry[transport] = created;
    return created.current;
  }
  if (kind !== undefined) return select(kind);
  return Promise.all([select("rocev2"), select("tcp")]).then(([roce, tcp]) => ({
    candidates: [...roce.candidates, ...tcp.candidates],
    probeWaitMs: Math.max(roce.probeWaitMs, tcp.probeWaitMs),
  }));
}
