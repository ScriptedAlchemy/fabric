import { parseProviderId } from "@fabric/contract";
import { isRecord } from "@fabric/contract/wire";
import type { ProviderId } from "@fabric/contract";
import type { Job } from "./jobs.ts";

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function duration(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function spanWidth(job: Job): number | undefined {
  if (job.mode !== "span" || job.state !== "succeeded" || job.exitCode !== 0 ||
      !duration(job.started) || !duration(job.finished) || job.finished <= job.started) return;

  const { receipt, distribution } = job;
  if (!isRecord(receipt) || receipt.kind !== "span" || !isRecord(receipt.exit) ||
      receipt.exit.status !== 0 || Object.keys(receipt.exit).length !== 1 ||
      !Array.isArray(receipt.members) || receipt.members.length < 2 || !isRecord(distribution)) return;

  const { providers, usedProviders, originProcesses, remoteProcesses, successfulRemoteProcesses } = distribution;
  if (providers !== receipt.members.length || !count(originProcesses) || originProcesses === 0 ||
      !count(remoteProcesses) || !count(successfulRemoteProcesses) ||
      successfulRemoteProcesses === 0 || successfulRemoteProcesses > remoteProcesses ||
      (job.remoteProcesses !== undefined && job.remoteProcesses !== remoteProcesses)) return;

  const ids = new Set<ProviderId>();
  let total = 0;
  let used = 0;
  for (const [index, member] of receipt.members.entries()) {
    if (!isRecord(member) || !isRecord(member.provider) || !count(member.processes) || member.warning !== undefined ||
        !isRecord(member.timings) || !duration(member.timings.admissionMs) ||
        !isRecord(member.timings.guest) || !duration(member.timings.guest.execMs)) return;
    const id = parseProviderId(member.provider.id);
    if (!id.ok || ids.has(id.value)) return;
    ids.add(id.value);
    // The CLI uses the first provider as the origin and the receipt preserves that order.
    if (index === 0 && member.processes !== originProcesses) return;
    total += member.processes;
    if (member.processes > 0) used++;
  }

  // The summary counts completed processes with a confirmed exit. The member receipts also count launch errors.
  if (!Number.isSafeInteger(total) || total !== originProcesses + remoteProcesses || usedProviders !== used) return;

  return ids.size;
}
