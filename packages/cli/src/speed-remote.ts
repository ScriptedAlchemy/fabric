import { isIPv4 } from "node:net";
import { isDeepStrictEqual } from "node:util";
import type { SpeedHost, SpeedLink } from "@fabric/bench/speed";
import { isSpeedHost } from "@fabric/bench/speed";
import type { ReadyProviderView } from "@fabric/contract";
import { membershipWire } from "@fabric/contract/membership";
import type { ProviderAddress } from "@fabric/contract/membership";
import { field, isRecord } from "@fabric/contract/wire";
import type { enrolledWorkspaces } from "./shell.ts";

const worker = ["packages/cli/dist/cli/main.mjs", "bench", "speed-worker"] as const;
type Session = Awaited<ReturnType<typeof enrolledWorkspaces>>["session"];
export const describeError = (error: unknown) => error instanceof Error ? error.message : String(error);
export interface LinkAddress { address: string; netmask: string }

export interface SpeedPeer {
  view: ReadyProviderView;
  target: ProviderAddress;
  cwd: string;
  host: SpeedHost;
  interfaces: LinkAddress[];
  rdma: string[];
  kvm: boolean;
}

function isLinkAddress(value: unknown): value is LinkAddress {
  return isRecord(value) && typeof value.address === "string" && isIPv4(value.address) &&
    typeof value.netmask === "string" && isIPv4(value.netmask);
}

export function remoteSpeed(session: Session, cwd: string, target: ProviderAddress) {
  async function run(input: object, signal: AbortSignal, onLine?: (out: unknown) => void) {
    if (session.owner(cwd).target.id !== target.id) throw new Error("Benchmark workspace ownership changed");
    let pending = "";
    const outcome = await session.run(cwd, "node", worker, {
      signal, cpus: 1, timeoutMs: 150_000, input: JSON.stringify(input),
      onEvent(event) {
        if (!onLine || event.type !== "output" || event.stream !== "stdout") return;
        pending += Buffer.from(event.chunk.base64, "base64").toString();
        let end: number;
        while ((end = pending.indexOf("\n")) >= 0) {
          try { onLine(membershipWire.document(Buffer.from(pending.slice(0, end)))); }
          finally { pending = pending.slice(end + 1); }
        }
      },
    });
    if (outcome.status !== "done") throw new Error(typeof outcome.reason === "string" ? outcome.reason : JSON.stringify(outcome.reason));
    if (outcome.receipt.provider.id !== target.id || outcome.receipt.backend.kind !== "process") throw new Error("Host probe receipt did not match its workspace owner");
    if (outcome.exitCode !== 0 || outcome.truncated.stdout) {
      throw new Error(outcome.stderr.split("\n").find(line => line.startsWith("fabric: "))?.slice("fabric: ".length) ||
        `Speed worker stopped with status ${outcome.exitCode}`);
    }
    return outcome.stdout.trim();
  }
  return {
    async request(input: object, signal: AbortSignal, onLine?: (out: unknown) => void): Promise<unknown> {
      return membershipWire.document(Buffer.from((await run(input, signal, onLine)).split("\n").at(-1) ?? ""));
    },
    async withService(input: object, signal: AbortSignal, use: (ready: unknown) => Promise<void>, persistent = false) {
      const stop = new AbortController();
      const ready = Promise.withResolvers<unknown>();
      const lifetime = AbortSignal.any([stop.signal, signal]);
      const job = run(input, lifetime, output => {
        const announcement = field(output, "ready");
        if (announcement !== undefined) ready.resolve(announcement);
      });
      void job.then(() => ready.reject(new Error("Provider stopped before announcing its speed service")), ready.reject);
      try {
        await use(await ready.promise);
        if (!persistent) await job;
      } finally {
        stop.abort();
        await job.catch(() => {});
      }
    },
  };
}

export function parseHostDetails(value: unknown) {
  if (!isRecord(value) || !isSpeedHost(value.host) || typeof value.kvm !== "boolean" ||
      !Array.isArray(value.interfaces) || !value.interfaces.every(isLinkAddress) || !Array.isArray(value.rdma) ||
      !value.rdma.every((address): address is string => typeof address === "string" && isIPv4(address))) {
    throw new Error("Invalid speed host information");
  }
  return { host: value.host, interfaces: value.interfaces, rdma: value.rdma, kvm: value.kvm };
}

const ipBits = (ip: string) => ip.split(".").reduce((bits, octet) => (bits << 8) | Number(octet), 0);
function onLink(host: LinkAddress, peer: LinkAddress) {
  const a = ipBits(host.address), b = ipBits(peer.address);
  const localMask = ipBits(host.netmask), peerMask = ipBits(peer.netmask);
  return !!localMask && !!peerMask && (a & localMask) === (b & localMask) && (a & peerMask) === (b & peerMask);
}

export function benchmarkLinks(source: SpeedPeer, destination: SpeedPeer) {
  const from = source.host.id, to = destination.host.id;
  const primary = [source.target.url, destination.target.url].map(url => new URL(url).hostname);
  const local = [source.target.url, ...(source.target.links ?? []).map(link => link.url)];
  const targets = [destination.target.url, ...(destination.target.links ?? []).map(link => link.url)];
  const links: Array<{ link: SpeedLink; url: string }> = [];
  for (const a of local) for (const b of targets) {
    const sourceIp = new URL(a).hostname, destinationIp = new URL(b).hostname;
    // A physical host can advertise multiple provider listeners on one address.
    if (sourceIp === destinationIp && from !== to) continue;
    const host = source.interfaces.find(entry => entry.address === sourceIp);
    const peer = destination.interfaces.find(entry => entry.address === destinationIp);
    if (!host || !peer || !onLink(host, peer)) continue;
    const kind = from === to ? "local-socket" : isDeepStrictEqual(primary, [sourceIp, destinationIp]) ? "lan" : "direct";
    const link = { from, to, source: sourceIp, destination: destinationIp, kind } satisfies SpeedLink;
    if (!links.some(item => isDeepStrictEqual(item.link, link))) links.push({ link, url: b });
  }
  return links;
}
