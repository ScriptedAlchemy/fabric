import type { SpanMemberReceipt, SpanResult } from "@fabric/client/span";
import type { FleetDiagnostic } from "@fabric/client/provider-pool";
import { parseReceipt } from "@fabric/contract";
import type { ProviderId } from "@fabric/contract";
import type { Job } from "./jobs.ts";

export interface Distribution {
  providers: number;
  usedProviders: number;
  onlineCpus?: number;
  originProcesses: number;
  remoteProcesses: number;
  successfulRemoteProcesses: number;
  directOutputBytes?: number;
  peakProcessRssKiB?: number;
  localMedianMs?: number;
}

export function median(values: number[]) {
  const ordered = values.sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle]! : (ordered[middle - 1]! + ordered[middle]!) / 2;
}

export function localBaseline(jobs: readonly Job[], workload: string) {
  const recent = jobs.filter(job => job.workload === workload && job.mode === "local" &&
    job.state === "succeeded" && job.finished !== undefined && job.finished > job.started)
    .sort((a, b) => b.finished! - a.finished!).slice(0, 5);
  return recent.length ? median(recent.map(job => job.finished! - job.started)) : undefined;
}

function directOutput(members: readonly SpanMemberReceipt[], origin: ProviderId) {
  const root = members.find(member => member.provider.id === origin);
  if (!root) return;
  let bytes = 0;
  for (const member of members) {
    if (member === root) continue;
    const incoming = root.transfers.find(t => t.kind === "span-link" && t.peer === member.provider.id);
    const outgoing = member.transfers.find(t => t.kind === "span-link" && t.peer === origin);
    if (incoming?.kind !== "span-link" || outgoing?.kind !== "span-link") return;
    const { stdout, stderr } = incoming.received;
    if (stdout !== outgoing.sent.stdout || stderr !== outgoing.sent.stderr) return;
    bytes += stdout + stderr;
  }
  return bytes;
}

export function summarizeSpan({ members, records }: SpanResult, origin: ProviderId) {
  const byProvider = new Map(members.map(member => [member.provider.id, {
    processes: 0, peak: 0, missingRss: false,
  }]));
  let remoteProcesses = 0, successfulRemoteProcesses = 0, originProcesses = 0;
  for (const record of records) {
    if ("error" in record.exit) continue;
    const host = byProvider.get(record.provider.id)!;
    host.processes++;
    if (record.maxRssKiB === null) host.missingRss = true;
    else host.peak = Math.max(host.peak, record.maxRssKiB);
    if (record.provider.id === origin) originProcesses++;
    else {
      remoteProcesses++;
      if ("status" in record.exit && record.exit.status === 0) successfulRemoteProcesses++;
    }
  }
  const resources = members.map(member => {
    const { processes, peak, missingRss } = byProvider.get(member.provider.id)!;
    return {
      provider: member.provider.name, processes,
      ...(member.backend && { backend: member.backend.kind }),
      ...(member.onlineCpus && { cpus: member.onlineCpus }),
      ...(member.cpuMs !== null && { cpuMs: member.cpuMs }),
      ...(processes && !missingRss && { maxRssKiB: peak }),
    };
  });
  const used = resources.filter(host => host.processes > 0);
  const directOutputBytes = directOutput(members, origin);
  const distribution: Distribution = {
    providers: members.length, usedProviders: used.length, originProcesses, remoteProcesses, successfulRemoteProcesses,
    ...(members.length && members.every(m => m.onlineCpus !== undefined) &&
      { onlineCpus: members.reduce((total, m) => total + m.onlineCpus!, 0) }),
    ...(directOutputBytes !== undefined && { directOutputBytes }),
    ...(used.length && used.every(host => host.maxRssKiB !== undefined) &&
      { peakProcessRssKiB: Math.max(...used.map(host => host.maxRssKiB!)) }),
  };
  return { resources, distribution };
}

export function refusalSummary(refusals: readonly FleetDiagnostic[]) {
  const groups = new Map<string, Set<string>>();
  for (const { name, state, why } of refusals) {
    const reason = `${state}: ${why}`;
    const names = groups.get(reason) ?? new Set<string>();
    names.add(name);
    groups.set(reason, names);
  }
  return Array.from(groups, ([reason, names]) => `${[...names].join(", ")} · ${reason}`);
}

export function jobHighlights(job: Job): string[] {
  const lines: string[] = [];
  const parsed = job.receipt === undefined ? undefined : parseReceipt(job.receipt);
  if (job.mode === "fleet" && parsed?.ok) lines.push(`Job ${job.id} · provider job ${parsed.value.job}`);
  const filesystem = parsed?.ok && parsed.value.kind === "guest" ? parsed.value.filesystem : undefined;
  if (filesystem) {
    lines.push(`Filesystem: ${filesystem.readBytes} bytes read · ${filesystem.writeBytes} bytes written`);
  }
  const d = job.distribution;
  if (d) {
    lines.push(`Used ${d.usedProviders} of ${d.providers} providers · ${d.onlineCpus ?? "unknown"} online vCPUs`,
      `Recorded processes: ${d.originProcesses} on origin · ${d.remoteProcesses} remote · ${d.successfulRemoteProcesses} remote successes`,
      `Direct output: ${d.directOutputBytes === undefined ? "unknown" : `${d.directOutputBytes} bytes`}`,
      `Largest recorded process peak RSS: ${d.peakProcessRssKiB === undefined ? "unknown" : `${d.peakProcessRssKiB} KiB`}`);
    if (job.state === "succeeded" && job.finished !== undefined) {
      const elapsed = job.finished - job.started;
      if (d.localMedianMs === undefined || elapsed <= 0) lines.push("No comparable local timing.");
      else {
        const delta = d.localMedianMs - elapsed;
        const change = delta === 0 ? "same elapsed time" : `${Math.abs(delta)} ms ${delta > 0 ? "faster" : "slower"}`;
        lines.push(`Local median: ${d.localMedianMs} ms · this run was ${change} including startup.`);
      }
      if (!d.successfulRemoteProcesses) lines.push("No successful remote process was recorded.");
    }
  }
  for (const reason of job.refusals ?? []) lines.push(`Placement: ${reason}`);
  return lines;
}

/** The last line of every run: the guest exit status, or the state of a job that has none, then where it ran and how to see more. */
export function exitLine(job: Job) {
  const outcome = job.exitCode === undefined ? job.state
    : job.state === "failed" && job.exitCode === 0 ? "exit 0 · failed" : `exit ${job.exitCode}`;
  const backends = [...new Set((job.resources ?? []).flatMap(host => host.backend ?? []))];
  const seconds = ((job.finished ?? Date.now()) - job.started) / 1000;
  return [`fabric: ${outcome}`, [job.placement, ...backends].join(" "),
    ...job.distribution ? [`processes on ${job.distribution.usedProviders} of ${job.distribution.providers} providers`] : [],
    `${seconds.toFixed(1)} s`, `fabric explain ${job.id.slice(0, 8)}`].join(" · ");
}

// Resolver errors from curl, wget, cargo, npm, pip, Go, Node, git and the C library.
const nameResolutionFailure = new RegExp([
  "unknown host", "could not resolve host", "couldn't resolve host", "temporary failure in name resolution",
  "name or service not known", "nodename nor servname", "name does not resolve", "no address associated with hostname",
  "getaddrinfo (?:enotfound|eai_again)", "no such host", "failed to lookup address", "dns error", "bad address '",
].join("|"), "i");
const tailBytes = 64 * 1024;

export const isolatedNetworkHint = "Guest network was isolated; rerun with --network direct.";

/** The hint for a failed job whose guest had no network and whose retained output ends in a resolver error. */
export function isolatedNetworkFailure(network: Job["network"], failed: boolean, output: Uint8Array) {
  if (network !== "isolated" || !failed) return;
  const tail = Buffer.from(output.subarray(Math.max(0, output.length - tailBytes))).toString("utf8");
  return nameResolutionFailure.test(tail) ? isolatedNetworkHint : undefined;
}

/** Keeps the last bytes a job wrote, enough to recognize why it failed. */
export function outputTail() {
  const chunks: Buffer[] = [];
  let length = 0;
  return {
    push(bytes: Uint8Array) {
      if (!bytes.length) return;
      chunks.push(Buffer.from(bytes));
      length += bytes.length;
      while (chunks.length > 1 && length - chunks[0]!.length >= tailBytes) length -= chunks.shift()!.length;
    },
    get bytes() { return Buffer.concat(chunks, length); },
  };
}
