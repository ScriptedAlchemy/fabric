import { createHash } from "node:crypto";
import type { JobRun, Network, NonEmpty, PhaseRun, PhaseSummary, Provider, Run, TimingSummary } from "./types.ts";

export const sha256Pattern = /^[a-f0-9]{64}$/;
export const hash = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
export const isText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
export const isSha256 = (value: unknown): value is string => typeof value === "string" && value.length === 64 && sha256Pattern.test(value);
export const isWorkDigest = (value: unknown): value is string =>
  isSha256(value) && value !== "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
export const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function validKernelImage(backend: string, image: unknown): boolean {
  return backend === "process" ? image === undefined : isSha256(image);
}

export function armOrder<Arm extends string>(arms: NonEmpty<Arm>, round: number): readonly Arm[] {
  const offset = (round - 1) % arms.length;
  return [...arms.slice(offset), ...arms.slice(0, offset)];
}

export function networkFor(providers: NonEmpty<Provider>, sameHostNetwork: "none" | "local-socket" = "local-socket"): Network {
  if (providers.length === 1) return "none";
  return new Set(providers.map(provider => provider.identity.id)).size === providers.length ? "hardware" : sameHostNetwork;
}

export function kernelsFor(runs: readonly Run[]): string[] {
  const hashes = new Set<string>();
  for (const run of runs) {
    if (run.status === "skipped") continue;
    for (const phase of run.phases) {
      for (const { receipt } of phase.jobs) if (receipt?.imageSha256 !== undefined) hashes.add(receipt.imageSha256);
    }
  }
  return [...hashes].sort();
}

export function phaseDigest(jobs: readonly JobRun[]): string | undefined {
  const digests = jobs.flatMap(job => job.sha256 === undefined ? [] : [job.sha256]);
  const [first] = digests;
  if (!first || digests.length !== jobs.length) return undefined;
  return digests.length === 1 ? first : hash(digests.join("\n"));
}

export class Proofs {
  private readonly work = new Map<string, { label: string; sha256: string }>();
  private readonly images = new Map<string, { label: string; sha256: string }>();

  check(phase: PhaseRun, label: string): string | undefined {
    for (const job of phase.jobs) {
      if (job.receipt?.imageSha256 === undefined) continue;
      const key = JSON.stringify([job.provider, job.receipt.backend]);
      const old = this.images.get(key);
      const sha256 = job.receipt.imageSha256;
      if (old && old.sha256 !== sha256) {
        return `${label}: ${job.provider}/${job.receipt.backend} image changed from ${old.sha256} (${old.label}) to ${sha256}`;
      }
      this.images.set(key, old ?? { label, sha256 });
    }
    const sha256 = phase.sha256;
    if (!sha256) return phase.jobs.find(job => job.error)?.error;
    const old = this.work.get(phase.work);
    if (old && old.sha256 !== sha256) {
      return `${label} and ${old.label} disagree on ${phase.work}: ${sha256} vs ${old.sha256}`;
    }
    this.work.set(phase.work, old ?? { label, sha256 });
    return undefined;
  }
}

function timing(values: number[]): TimingSummary {
  const sorted = [...values].sort((a, b) => a - b);
  const left = sorted[Math.floor((sorted.length - 1) / 2)];
  const right = sorted[Math.floor(sorted.length / 2)];
  return {
    values,
    count: values.length,
    ...(values.length > 1 && left !== undefined && right !== undefined && { medianMs: left + (right - left) / 2 }),
  };
}

function jobTiming(phases: readonly PhaseRun[], field: "bootMs" | "execMs"): TimingSummary | undefined {
  const values = phases.flatMap(phase => {
    const value = phase.jobs.length === 1 ? phase.jobs[0]?.[field] : undefined;
    return value === undefined ? [] : [value];
  });
  return values.length ? timing(values) : undefined;
}

export function summarize(arms: NonEmpty<string>, runs: readonly Run[]): PhaseSummary[] {
  return arms.flatMap(arm => {
    const byWork = new Map<string, PhaseRun[]>();
    for (const run of runs) {
      if (run.arm !== arm || run.status === "skipped") continue;
      for (const phase of run.phases) {
        if (phase.error !== undefined) continue;
        const previous = byWork.get(phase.work);
        if (previous) previous.push(phase);
        else byWork.set(phase.work, [phase]);
      }
    }
    return [...byWork].map(([work, phases]) => {
      const bootMs = jobTiming(phases, "bootMs");
      const execMs = jobTiming(phases, "execMs");
      return { arm, work, ms: timing(phases.map(phase => phase.ms)), ...(bootMs && { bootMs }), ...(execMs && { execMs }) };
    });
  });
}
