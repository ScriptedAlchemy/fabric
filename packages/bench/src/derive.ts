import { createHash } from "node:crypto";
import type {
  BenchmarkRecord, FleetBackend, FleetComparison, JobRun, Network, NonEmpty, PhaseRun, PhaseSummary, Provider, Run, TimingSummary,
} from "./types.ts";

const sha256Pattern = /^[a-f0-9]{64}$/;
export const hash = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
export const isText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
export const isSha256 = (value: unknown): value is string => typeof value === "string" && value.length === 64 && sha256Pattern.test(value);
export const isWorkDigest = (value: unknown): value is string =>
  isSha256(value) && value !== "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
export const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const left = sorted[Math.floor((sorted.length - 1) / 2)]!;
  const right = sorted[Math.floor(sorted.length / 2)]!;
  if (left < 0 && right > 0) return (left + right) / 2;
  return left + (right - left) / 2;
}

export function validKernelImage(backend: string, image: unknown): boolean {
  return backend === "process" ? image === undefined : isSha256(image);
}

export function armOrder<Arm extends string>(arms: NonEmpty<Arm>, round: number): readonly Arm[] {
  const offset = (round - 1) % arms.length;
  return [...arms.slice(offset), ...arms.slice(0, offset)];
}

export function hasAllRuns(arms: NonEmpty<string>, rounds: number, runs: readonly Run[]): boolean {
  return runs.length === rounds * arms.length && runs.every(({ round, arm }, index) => {
    const expected = Math.floor(index / arms.length) + 1;
    return round === expected && arm === armOrder(arms, expected)[index % arms.length];
  });
}

export function networkFor(providers: NonEmpty<Provider>, sameHostNetwork: "none" | "local-socket" = "local-socket"): Network {
  if (providers.length === 1) return "none";
  return new Set(providers.map(provider => provider.identity.id)).size > 1 ? "hardware" : sameHostNetwork;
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
  const medianMs = values.length > 1 ? median(values) : null;
  return {
    values,
    count: values.length,
    ...(medianMs !== null && { medianMs }),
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

export const fleetWork = "24 independent jobs";
export type FleetWorkItem = { readonly index: number; readonly mebibytes: number; readonly sha256: string };
let fleetWorkload: NonEmpty<FleetWorkItem> | undefined;

export function fleetWorkItems(): NonEmpty<FleetWorkItem> {
  if (fleetWorkload) return fleetWorkload;
  const zeros = Buffer.alloc(1024 * 1024);
  function item(index: number): FleetWorkItem {
    const mebibytes = [1, 8, 24][index % 3]!;
    const sha256 = createHash("sha256").update(`fabric fleet job ${index + 1}\n`);
    for (let i = 0; i < mebibytes; i++) sha256.update(zeros);
    return { index, mebibytes, sha256: sha256.digest("hex") };
  }
  return fleetWorkload = [item(0), ...Array.from({ length: 23 }, (_, i) => item(i + 1))];
}

export function deriveFleetComparison({ arms, rounds, runs, providers }: Pick<BenchmarkRecord, "arms" | "rounds" | "runs" | "providers">): FleetComparison {
  const unavailable = (reason: string): FleetComparison => ({ status: "unavailable", reason });
  if (arms.length !== 2 || !arms.includes("one") || !arms.includes("all")) {
    return unavailable("The fleet comparison requires the one and all arms.");
  }
  if (!isCount(rounds) || !hasAllRuns(arms, rounds, runs)) {
    return unavailable("Every round needs one uniquely matched pair of one and all runs.");
  }

  const baseline = providers[0];
  const byName = new Map(providers.map(provider => [provider.name, provider]));
  const hostIds = new Set(providers.map(provider => provider.identity.id));
  if (hostIds.size < 2) return unavailable("The selected providers represent fewer than two distinct hosts.");

  const expected = fleetWorkItems();
  const sha256 = hash(expected.map(item => item.sha256).join("\n"));
  const one = { times: new Array<number>(), counts: new Map<string, number>() };
  const all = { times: new Array<number>(), counts: new Map<string, number>() };
  let kernel: { backend: FleetBackend; imageSha256: string } | undefined;
  for (const run of runs) {
    const label = `Round ${run.round} ${run.arm} arm`;
    if (run.status !== "passed") return unavailable(`${label} ${run.status}. ${run.reason}`);
    const [phase] = run.phases;
    if (!phase || run.phases.length !== 1 || phase.work !== fleetWork || phase.error !== undefined || phase.jobs.length !== expected.length) {
      return unavailable(`${label} needs one successful workload of ${expected.length} jobs.`);
    }
    if (!Number.isFinite(phase.ms) || phase.ms <= 0) return unavailable(`${label} needs a positive, finite wall time.`);
    const totals = run.arm === "one" ? one : all;
    const usedHosts = new Set<string>();
    for (const [index, job] of phase.jobs.entries()) {
      const provider = job.provider === null ? undefined : byName.get(job.provider);
      const { receipt, backend } = job;
      if (!provider || job.error !== undefined || receipt?.exitCode !== 0 || receipt.backend !== backend ||
          (backend !== "wasm" && backend !== "native-vm") || !provider.backends.includes(backend) || !isSha256(receipt.imageSha256)) {
        return unavailable(`${label} job ${index + 1} needs a successful guest receipt from a selected provider.`);
      }
      if (run.arm === "one" && provider !== baseline) return unavailable(`${label} must run every job on ${baseline.name}.`);
      if (job.sha256 !== expected[index]!.sha256) return unavailable(`${label} job ${index + 1} has the wrong digest.`);
      const { imageSha256 } = receipt;
      kernel ??= { backend, imageSha256 };
      if (kernel.backend !== backend || kernel.imageSha256 !== imageSha256) {
        return unavailable(`${label} job ${index + 1} used a different guest backend or kernel image.`);
      }
      const { id } = provider.identity;
      usedHosts.add(id);
      totals.counts.set(id, (totals.counts.get(id) ?? 0) + 1);
    }
    if (phase.sha256 !== sha256) return unavailable(`${label} has the wrong combined job digest.`);
    if (run.arm === "all" && usedHosts.size !== hostIds.size) {
      const idle = [...hostIds].filter(id => !usedHosts.has(id));
      return unavailable(`${label} completed no jobs on selected ${idle.length === 1 ? "host" : "hosts"} ${idle.join(", ")}.`);
    }
    totals.times.push(phase.ms);
  }

  function arm({ times, counts }: typeof one) {
    return { medianMs: timing(times).medianMs ?? times[0]!, hostCount: counts.size,
      jobsByHost: [...hostIds].flatMap(hostId => {
        const jobs = counts.get(hostId);
        return jobs === undefined ? [] : [{ hostId, jobs }];
      }) };
  }
  const reference = arm(one);
  const distributed = arm(all);
  const speedup = reference.medianMs / distributed.medianMs;
  if (!Number.isFinite(speedup) || speedup <= 0) return unavailable("The ratio of median wall times is outside the finite positive range.");
  return { status: "available", rounds, ...kernel!, sha256, one: reference, all: distributed, speedup };
}
