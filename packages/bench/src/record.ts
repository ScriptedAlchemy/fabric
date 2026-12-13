import { randomUUID } from "node:crypto";
import { link, mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { deriveFleetComparison, hasAllRuns, isCount, isSha256, isText, isWorkDigest, kernelsFor, networkFor, phaseDigest, Proofs, summarize, validKernelImage } from "./derive.ts";
import { checkSpeedMeasurements } from "./speed-record.ts";
import type { SpeedRecord } from "./speed-record.ts";
import { isBenchmarkMode, type BenchmarkRecord, type JobRun, type NonEmpty, type PhaseRun, type Provider, type Run, type Toolchain } from "./types.ts";

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const array = (value: unknown): value is unknown[] => Array.isArray(value);
const words = (value: unknown): value is NonEmpty<string> => array(value) && value.length > 0 && value.every(isText);
const ms = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const optional = <T>(value: unknown, check: (value: unknown) => value is T): value is T | undefined => value === undefined || check(value);
const version = (value: unknown) => typeof value === "string" && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)*$/.test(value);

export function isToolchain(value: unknown): value is Toolchain {
  return object(value) && version(value.node) && version(value.tsc);
}

export function isProvider(value: unknown): value is Provider {
  if (!object(value) || !isText(value.name) || !array(value.backends) || !value.backends.every(isText) ||
      new Set(value.backends).size !== value.backends.length || !object(value.identity) || !object(value.load)) return false;
  const { platform, architecture, hardwareModel, id, cores } = value.identity;
  const { loadAverage, busiest } = value.load;
  return [platform, architecture, hardwareModel, id].every(isText) && isCount(cores) &&
    array(loadAverage) && loadAverage.length === 3 && loadAverage.every(ms) &&
    (busiest === undefined || (array(busiest) && busiest.every(isText)));
}

function isGuestEvents(value: unknown): value is NonNullable<JobRun["guestEvents"]> {
  return object(value) && ms(value.bootedMs) && ms(value.stoppedMs) && value.bootedMs <= value.stoppedMs;
}

function isJobRun(value: unknown): value is JobRun {
  if (!object(value) || !(isText(value.provider) || value.provider === null) || !isText(value.backend) || !ms(value.ms) ||
      !optional(value.bootMs, ms) || !optional(value.execMs, ms) || !optional(value.sha256, isWorkDigest) ||
      !optional(value.guestEvents, isGuestEvents) || !optional(value.error, isText)) return false;
  const { receipt, error, sha256 } = value;
  if (receipt === undefined) return error !== undefined && sha256 === undefined;
  if (value.provider === null || !object(receipt) || !isText(receipt.backend) || !validKernelImage(receipt.backend, receipt.imageSha256) ||
      (receipt.exitCode !== null && !Number.isInteger(receipt.exitCode))) return false;
  // Historical schema-2 records predate toolchain capture. New process receipts require it when measured.
  if (receipt.toolchain !== undefined && (receipt.backend !== "process" || !isToolchain(receipt.toolchain))) return false;
  const succeeded = value.backend === receipt.backend && receipt.exitCode === 0 && sha256 !== undefined;
  return succeeded ? error === undefined : error !== undefined && sha256 === undefined;
}

function readRuns(value: unknown, problems: string[]): Run[] | undefined {
  if (!array(value)) {
    problems.push("runs must be an array");
    return undefined;
  }
  const runs: Run[] = [];
  for (const [i, run] of value.entries()) {
    const path = `runs[${i}]`;
    if (!object(run) || !isCount(run.round) || !isText(run.arm)) {
      problems.push(`${path} needs an arm and round`);
      continue;
    }
    const { arm, round, status, reason } = run;
    if (status === "skipped" && isText(reason) && run.phases === undefined) {
      runs.push({ arm, round, status, reason });
      continue;
    }
    if (!((status === "passed" && reason === undefined) || (status === "failed" && isText(reason))) || !array(run.phases)) {
      problems.push(`${path} has an invalid outcome, reason or phases`);
      continue;
    }
    const phases: PhaseRun[] = [];
    for (const [j, phase] of run.phases.entries()) {
      const place = `${path}.phases[${j}]`;
      if (!object(phase) || !isText(phase.work) || !ms(phase.ms) ||
          !array(phase.jobs) || !phase.jobs.length || !optional(phase.sha256, isSha256) || !optional(phase.error, isText)) {
        problems.push(`${place} needs valid work, job attempts, timing and proof fields`);
        continue;
      }
      const jobs = phase.jobs.filter((job, k): job is JobRun => {
        if (isJobRun(job)) return true;
        problems.push(`${place}.jobs[${k}] needs valid origin, outcome, timing and image receipt fields, including any process toolchain`);
        return false;
      });
      if (jobs.length !== phase.jobs.length) continue;
      const { work, ms: elapsed, sha256, error } = phase;
      phases.push({ work, ms: elapsed, jobs, ...(sha256 && { sha256 }), ...(error && { error }) });
    }
    if (phases.length !== run.phases.length) continue;
    if (status === "passed") runs.push({ arm, round, status, phases });
    else if (status === "failed" && isText(reason)) runs.push({ arm, round, status, phases, reason });
  }
  return runs.length === value.length ? runs : undefined;
}

function checkProofs(runs: readonly Run[], providers: readonly Provider[], fleet: boolean, problems: string[]): void {
  const proofs = new Proofs();
  for (const [i, run] of runs.entries()) {
    if (run.status === "skipped") continue;
    if (run.status === "passed" && (!run.phases.length || run.phases.some(phase => phase.error !== undefined))) {
      problems.push(`runs[${i}] has no successful arm outcome`);
    }
    if (new Set(run.phases.map(phase => phase.work)).size !== run.phases.length) {
      problems.push(`runs[${i}] has repeated work names`);
    }
    for (const [j, phase] of run.phases.entries()) {
      const path = `runs[${i}].phases[${j}]`;
      for (const job of phase.jobs) {
        if (fleet && job.provider === null) continue;
        if (!providers.some(provider => provider.name === job.provider && provider.backends.includes(job.backend))) {
          problems.push(`${path} names an unlisted provider or backend: ${job.provider}/${job.backend}`);
        }
      }
      const expected = phaseDigest(phase.jobs);
      if (phase.sha256 !== expected) problems.push(`${path} sha256 does not match its jobs`);
      const error = proofs.check(phase, `round ${run.round}, arm ${run.arm}, work ${phase.work}`);
      if (phase.error !== error) problems.push(`${path} outcome does not match its job and digest checks`);
    }
  }
}

/** Check an untrusted schema-2 record, collecting problems for independent fields. */
export function validateRecord(record: unknown): string[] {
  if (!object(record)) return ["A benchmark record must be an object"];
  const problems: string[] = [];
  const { arms, rounds, network, mode, startedAt } = record;
  if (record.schema !== 2) problems.push("schema must be 2");
  if (mode !== "speed" && (typeof mode !== "string" || !isBenchmarkMode(mode))) problems.push("invalid benchmark mode");
  if (typeof startedAt !== "string" || !Number.isFinite(Date.parse(startedAt))) problems.push("invalid startedAt timestamp");
  if (!isText(record.scope)) problems.push("scope must describe the measurement");
  if (!words(record.method)) problems.push("method must describe the measurement steps");
  if (!words(record.doesNotShow)) problems.push("doesNotShow must contain at least one limitation");
  if (network !== "none" && network !== "local-socket" && network !== "hardware") problems.push("invalid network");
  const providers = array(record.providers) ? record.providers.filter(isProvider) : [];
  const [first, ...rest] = providers;
  if (!first || !array(record.providers) || providers.length !== record.providers.length ||
      new Set(providers.map(provider => provider.name)).size !== providers.length) {
    problems.push("providers must have unique names, host identity, backends and load at start");
  } else if (mode === "checkpoint-motion" && providers.length !== 2) {
    problems.push("checkpoint motion requires two provider roles");
  } else if (mode !== "speed" && network !== networkFor([first, ...rest], mode === "checkpoint-motion" ? "none" : "local-socket")) {
    problems.push("network does not match the provider identities");
  }

  if (!array(record.kernels) || !record.kernels.every(isSha256)) problems.push("kernels must be a list of image hashes");
  if (record.fleetComparison !== undefined && mode !== "fleet") problems.push("fleetComparison requires fleet mode");
  if (mode === "speed") {
    checkSpeedMeasurements(record, first ? [first, ...rest] : undefined, problems);
    return problems;
  }
  if (!words(arms) || new Set(arms).size !== arms.length) problems.push("arms must be distinct and named");
  if (!isCount(rounds)) problems.push("rounds must be a positive integer");
  if (!array(record.summary)) problems.push("summary must be an array");
  const runs = readRuns(record.runs, problems);
  if (runs) {
    checkProofs(runs, providers, mode === "fleet", problems);
    if (words(arms) && isCount(rounds)) {
      if (!hasAllRuns(arms, rounds, runs)) problems.push("runs do not contain every arm in alternating round order");
      if (!isDeepStrictEqual(record.summary, summarize(arms, runs))) problems.push("runs do not reproduce summary");
      if (mode === "fleet" && record.fleetComparison !== undefined && first &&
          !isDeepStrictEqual(record.fleetComparison, deriveFleetComparison({ arms, rounds, runs, providers: [first, ...rest] }))) {
        problems.push("runs and provider identities do not reproduce fleetComparison");
      }
    }
    if (!isDeepStrictEqual(record.kernels, kernelsFor(runs))) problems.push("runs do not reproduce kernels");
  }
  return problems;
}

/** Publish a complete record under a unique filename without replacing another record. */
export async function writeRecord(record: BenchmarkRecord | SpeedRecord, directory: string): Promise<string> {
  const problems = validateRecord(record);
  if (problems.length) throw new TypeError(problems.join("\n"));
  return writeBenchmarkFile(record, directory);
}

export async function writeBenchmarkFile(record: { mode: string; startedAt: string }, directory: string): Promise<string> {
  await mkdir(directory, { recursive: true });
  const stem = `${record.mode}-${new Date(record.startedAt).toISOString().replaceAll(":", "-")}-${randomUUID()}`;
  const path = join(directory, stem + ".json");
  const staging = join(directory, "." + stem + ".tmp");
  const file = await open(staging, "wx");
  try {
    try { await file.writeFile(JSON.stringify(record, null, 2) + "\n"); }
    finally { await file.close(); }
    await link(staging, path);
    return path;
  } finally {
    await rm(staging);
  }
}

/** Replaces an existing record file at once, so a reader never sees a partial file. */
export async function replaceBenchmarkFile(record: object, path: string): Promise<string> {
  const staging = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  const file = await open(staging, "wx");
  try {
    try { await file.writeFile(JSON.stringify(record, null, 2) + "\n"); }
    finally { await file.close(); }
    await rename(staging, path);
    return path;
  } catch (error) {
    await rm(staging, { force: true });
    throw error;
  }
}
