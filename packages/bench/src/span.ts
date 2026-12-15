import { createHash, randomUUID } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip, createZstdDecompress } from "node:zlib";
import type { SpanMemberReceipt, SpanProvider, SpanResult } from "@fabric/client/span";
import { decodeJsonText } from "@fabric/contract";
import type { Mount, NativeVmBackend, ProviderCapabilities, WasmBackend } from "@fabric/contract";
import { membershipWire } from "@fabric/contract/membership";
import { spanExitCode } from "@fabric/contract/span";
import { armOrder, hash, isSha256 } from "./derive.ts";
import { replaceBenchmarkFile, writeBenchmarkFile } from "./record.ts";
import { mixCommand, mixJobCommand, mixProbeOverlap, mixStartMethod, readMixObservation, spanMount } from "./span-mix.ts";
import type { MixJob, MixTier, SpanMix } from "./span-mix.ts";
import type { HostLoad, MachineIdentity } from "./types.ts";

export { realJobs } from "./span-mix-real.ts";
export { mixJobs, mixProcessLabel, prepareSpanMix, spanMount } from "./span-mix.ts";
export type { MixTier } from "./span-mix.ts";
export { fingerprintSpanRuntime } from "./fingerprint.ts";

const classicArms = ["one", "wide", "span"] as const;
const mixArms = [...classicArms, "batch"] as const;
const controlArms = ["supervised", "supervised-wide", "persistent-one", "persistent-wide", "persistent-span"] as const;
type Arm = typeof classicArms[number] | typeof mixArms[number] | typeof controlArms[number];
type Phase = Arm | "alone";
type Backend = "wasm" | "native-vm";

const matchedComparisons = [
  { reference: "supervised", arm: "span", phase: "cold" },
  { reference: "supervised-wide", arm: "span", phase: "cold" },
  { reference: "persistent-one", arm: "persistent-span", phase: "first" },
  { reference: "persistent-wide", arm: "persistent-span", phase: "first" },
  { reference: "persistent-one", arm: "persistent-span", phase: "steady" },
  { reference: "persistent-wide", arm: "persistent-span", phase: "steady" },
] as const satisfies readonly { reference: Arm; arm: Arm; phase: "cold" | "first" | "steady" }[];

type MatchedComparison = typeof matchedComparisons[number] & {
  referenceMs: number | null;
  measuredMs: number | null;
  speedup: number | null;
};

export const hashJobs = 80;

export interface SpanWork {
  command: readonly [string, ...string[]];
  expected: ReadonlyMap<string, string>;
  output: string;
  decode?: ReadonlyMap<string, "gzip" | "zstd">;
}

// Each job is one exec of /bin/sh, which the span supervisor can place. It hashes its own stream of zeros behind a
// line naming the job, so CPU time is the work and every output differs.
const hashJob = '{ echo "$1"; head -c "$2" /dev/zero; } | sha256sum > "$FABRIC_SPAN_OUTPUT/$1.sha256"';
const hashCommand = `i=1
pids=
failed=0
while [ "$i" -le "$1" ]; do
  /bin/sh -ec '${hashJob}' fabric-span-job "$i" "$2" &
  pids="$pids $!"
  i=$((i + 1))
done
for pid in $pids; do wait "$pid" || failed=1; done
exit "$failed"`;

export function prepareSpanHashes(jobMiB: number): SpanWork {
  const expected = new Map<string, string>();
  const zeros = Buffer.alloc(1 << 20);
  for (let i = 1; i <= hashJobs; i++) {
    const stream = createHash("sha256").update(`${i}\n`);
    for (let written = 0; written < jobMiB; written++) stream.update(zeros);
    expected.set(`${i}.sha256`, hash(`${stream.digest("hex")}  -\n`));
  }
  return { command: ["/bin/sh", "-ec", hashCommand, "fabric-span-hash", String(hashJobs), String(jobMiB * 2 ** 20)], expected, output: "out" };
}

export function spanOutputPath(value: string) {
  if (value.split("/").some(part => !part || part === "." || part === ".." || part.includes("\0"))) {
    throw new Error(`Invalid relative span output path ${JSON.stringify(value)}`);
  }
  return value;
}

export function parseSpanManifest(text: string): ReadonlyMap<string, string> {
  const value = membershipWire.document(new TextEncoder().encode(text));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object of relative output paths and SHA-256 hashes.");
  const entries = Object.entries(value);
  const manifest = new Map<string, string>();
  for (const [path, digest] of entries) {
    if (!isSha256(digest)) throw new Error(`Invalid SHA-256 for ${path}.`);
    manifest.set(spanOutputPath(path), digest);
  }
  if (!manifest.size) throw new Error("The expected output manifest has no files.");
  return manifest;
}

async function fileHash(path: string, decode?: "gzip" | "zstd") {
  const digest = createHash("sha256");
  const stream = createReadStream(path);
  if (!decode) {
    for await (const chunk of stream) digest.update(chunk);
    return { sha256: digest.digest("hex") };
  }
  const decoded = createHash("sha256");
  await pipeline(stream, async function* (chunks) {
    for await (const chunk of chunks) {
      digest.update(chunk);
      yield chunk;
    }
  }, decode === "gzip" ? createGunzip() : createZstdDecompress(), async chunks => {
    for await (const chunk of chunks) decoded.update(chunk);
  });
  return { sha256: digest.digest("hex"), decodedSha256: decoded.digest("hex") };
}

async function verify(directory: string, { expected, decode }: SpanWork) {
  const issues = new Map<string, string>();
  const hashes: { path: string; sha256: string; decodedSha256?: string }[] = [];
  const seen = new Set<string>();
  async function visit(relative: string) {
    const entries = await readdir(join(directory, relative), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await visit(path);
      } else if (entry.isFile()) {
        seen.add(path);
        try {
          const proof = await fileHash(join(directory, path), decode?.get(path));
          hashes.push({ path, ...proof });
          if (!expected.has(path)) issues.set(path, `Unexpected output ${path}`);
          else if ((proof.decodedSha256 ?? proof.sha256) !== expected.get(path)) issues.set(path, `SHA-256 mismatch for ${path}`);
        } catch (error) {
          issues.set(path, `Could not verify ${path}: ${String(error)}`);
        }
      } else issues.set(path, `Output ${path} is not a regular file`);
    }
  }
  await visit("");
  for (const path of expected.keys()) if (!seen.has(path)) issues.set(path, `Missing output ${path}`);
  return { hashes, issues };
}

export interface SpanBenchRun {
  command: SpanWork["command"];
  cpus: number;
  memoryMiB?: number;
  env: Record<string, string>;
}

/** Resolved inputs supplied by the adapter, before looking up an earlier series. */
export interface SpanExecutionIdentity {
  memoryMiB: number;
  deadlineMs: number;
  cwd?: string;
  env: Readonly<Record<string, string>>;
  user?: string;
  timeoutMs?: number;
  rootSha256?: string;
  imageIdentity?: string;
  mounts: readonly Mount[];
  agentSha256: string;
  runnerSha256: string;
  providers: readonly {
    id: string;
    release: string;
    backend: NativeVmBackend | WasmBackend;
    limits: ProviderCapabilities["limits"];
  }[];
}

export interface SpanBenchOptionsBase {
  rounds: number;
  cpus: number;
  root: string;
  backend: Backend;
  providers: readonly [SpanProvider, SpanProvider, ...SpanProvider[]];
  method: string;
  physicalHosts: readonly MachineIdentity[];
  exporter: { providerId: string; host: MachineIdentity };
  clientHost: MachineIdentity;
  execution: SpanExecutionIdentity;
  sampleLoad(): Promise<SpanHostLoad[]>;
  run(request: SpanBenchRun & { providers: SpanProvider[]; supervise: boolean; matched?: true;
    repeat?: { env: Record<string, string> } }): Promise<SpanBenchAttempt>;
  signal: AbortSignal;
}

type SpanBenchOptions = SpanBenchOptionsBase & (
  | { workload: "hash" | "command"; work: SpanWork }
  | { workload: "mix"; work: SpanMix; runBatch(requests: SpanBenchRun[]): Promise<SpanBenchAttempt[]> }
);

interface SpanHostLoad extends HostLoad {
  hostId: string;
}

export interface SpanBenchAttempt extends SpanResult {
  provider?: SpanProvider;
  stderr?: string;
  work?: { start: number; end: number };
  agentDiagnostics: { provider: SpanProvider; text: string }[];
  cleanup?: string;
  lifecycle?: {
    openMs: number; firstMs: number; steadyMs?: number; closeMs: number;
    steady?: { exit: SpanResult["exit"]; records: SpanResult["records"]; stderr?: string };
  };
}

interface MixJobMeasurement extends Awaited<ReturnType<typeof readMixObservation>> {
  id: MixJob;
  providers: SpanProvider[];
  routed: string[];
  slowdown: number | null;
  outputCorrect: boolean;
  errors: string[];
}

export interface SpanMeasurement {
  round: number;
  arm: Phase;
  job?: MixJob;
  wallMs: number;
  workMs: number | null;
  workIntervals: NonNullable<SpanBenchAttempt["work"]>[];
  exitCode: number;
  roots: SpanResult["exit"][];
  rootStderr?: string[];
  records: SpanResult["records"];
  memberReceipts: SpanMemberReceipt[];
  agentDiagnostics: SpanBenchAttempt["agentDiagnostics"];
  hashes: Awaited<ReturnType<typeof verify>>["hashes"];
  errors: string[];
  loadBefore: SpanHostLoad[];
  loadAfter: SpanHostLoad[];
  jobs?: MixJobMeasurement[];
  probeOverlap?: ReturnType<typeof mixProbeOverlap>;
  reservation?: { cpus: number; memoryMiB: number; members: { provider: SpanProvider; cpus: number; memoryMiB: number }[] };
  reuse?: Omit<NonNullable<SpanBenchAttempt["lifecycle"]>, "steady"> & {
    bootIds: { provider: SpanProvider; bootId: string }[];
    steady?: NonNullable<NonNullable<SpanBenchAttempt["lifecycle"]>["steady"]> & {
      hashes: Awaited<ReturnType<typeof verify>>["hashes"];
      errors: string[];
      jobs?: Awaited<ReturnType<typeof readMixObservation>>[];
    };
  };
}

function median(samples: number[]) {
  samples.sort((a, b) => a - b);
  const left = samples[Math.floor((samples.length - 1) / 2)];
  const right = samples[Math.floor(samples.length / 2)];
  return left === undefined || right === undefined ? null : left + (right - left) / 2;
}

/** What a record was planned to measure. A rerun resumes a record only when its plan is identical. */
export interface SpanPlan {
  schema: 2;
  workload: string;
  tier?: string;
  backend: Backend;
  cpus: number;
  memoryMiB: number;
  providers: string[];
  providerIds: string[];
  remotePlacement?: { jobs: readonly MixJob[]; providers: string[] };
  rounds: number;
  /** The batch arm takes part in this many of the measured rounds, the first ones. */
  batchRounds?: number;
  warmup: boolean;
  matchedControls?: true;
  /** Hash of the resolved work, configuration, hosts and executable build identities. */
  inputsSha256: string;
  /** Live external mounts have no immutable input snapshot and cannot be resumed automatically. */
  resumable: boolean;
}

interface SpanStep {
  phase: "alone" | "warmup" | "runs";
  round: number;
  arm: Phase;
  job?: MixJob;
}

/** The finished part of an earlier record with the same plan. */
export interface SpanProgress {
  plan: SpanPlan;
  startedAt: string;
  kernels: string[];
  alone: SpanMeasurement[];
  warmup: SpanMeasurement[];
  runs: SpanMeasurement[];
}

type SpanPlanOptions = Pick<SpanBenchOptionsBase,
  "backend" | "cpus" | "providers" | "rounds" | "physicalHosts" | "exporter" | "clientHost" | "execution"> & {
  workload: string;
  work: SpanWork & Pick<SpanMix, "remoteJobs">;
  tier?: string;
  batchRounds?: number;
  warmup: boolean;
  matchedControls?: boolean;
};

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item !== null && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
}

let implementationSha256: string | undefined;

export function spanPlan({ workload, work, tier, backend, cpus, providers, rounds, batchRounds, warmup, matchedControls,
  physicalHosts, exporter, clientHost, execution }: SpanPlanOptions): SpanPlan {
  if (!execution || !Number.isSafeInteger(execution.memoryMiB) || execution.memoryMiB < 1 ||
      !Number.isSafeInteger(execution.deadlineMs) || execution.deadlineMs < 1 || !Array.isArray(execution.mounts) ||
      !Array.isArray(execution.providers) ||
      !isSha256(execution.agentSha256) || !isSha256(execution.runnerSha256) ||
      execution.rootSha256 !== undefined && !isSha256(execution.rootSha256)) {
    throw new Error("A span resume plan needs resolved guest resources and immutable input/build identities.");
  }
  if (physicalHosts.length !== providers.length || execution.providers.length !== providers.length ||
      providers.some((provider, index) => {
        const build = execution.providers[index];
        return !provider.id || !physicalHosts[index]?.id || build?.id !== provider.id || !isSha256(build.release) ||
          build.backend.kind !== backend || !isSha256(build.backend.kind === "wasm" ? build.backend.wasmKernel : build.backend.nativeLinuxImage);
      })) {
    throw new Error("A span resume plan needs the ordered provider, physical host and backend build identities.");
  }
  implementationSha256 ??= hash(readFileSync(new URL(import.meta.url)));
  const sortedEntries = (map: ReadonlyMap<string, string>) => [...map].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const inputsSha256 = hash(canonical({
    implementationSha256,
    work: { ...work, expected: sortedEntries(work.expected), decode: sortedEntries(work.decode ?? new Map()) },
    execution, providers, physicalHosts, exporter, clientHost,
  }));
  return { schema: 2, workload, ...(tier !== undefined && { tier }), backend, cpus, providers: providers.map(provider => provider.name),
    providerIds: providers.map(provider => provider.id), memoryMiB: execution.memoryMiB, rounds,
    ...(work.remoteJobs?.length && { remotePlacement: {
      jobs: [...work.remoteJobs],
      providers: providers.filter((_, i) => physicalHosts[i]!.id !== physicalHosts[0]!.id).map(p => p.id),
    } }),
    ...(batchRounds !== undefined && batchRounds < rounds && { batchRounds }), warmup, ...(matchedControls && { matchedControls: true }),
    inputsSha256, resumable: execution.mounts.length === 0 };
}

const sameSpanPlan = (a: unknown, b: SpanPlan) => canonical(a) === canonical(b);

const spanBootIdPattern = /^fabric-span: boot-id=([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i;

function parseSpanBoots(targetIds: readonly string[], agentDiagnostics: SpanMeasurement["agentDiagnostics"]) {
  if (!Array.isArray(agentDiagnostics)) return;
  const targets = new Set(targetIds);
  const byProvider = new Map<string, NonNullable<SpanMeasurement["reuse"]>["bootIds"][number]>();
  const seenBoots = new Set<string>();
  for (const diagnostic of agentDiagnostics) {
    if (typeof diagnostic?.provider?.id !== "string" || typeof diagnostic.text !== "string") return;
    const { provider, text } = diagnostic;
    if (!targets.has(provider.id)) continue;
    const bootId = spanBootIdPattern.exec(text)?.[1]?.toLowerCase();
    if (!bootId) continue;
    if (byProvider.has(provider.id) || seenBoots.has(bootId)) return;
    byProvider.set(provider.id, { provider, bootId });
    seenBoots.add(bootId);
  }
  if (byProvider.size === targetIds.length) return targetIds.map(id => byProvider.get(id)!);
}

const isDistributed = (arm: Phase) => arm === "span" || arm === "persistent-span";

function armAllocation(plan: SpanPlan, arm: Phase) {
  const distributed = isDistributed(arm);
  const wide = arm === "wide" || arm === "supervised-wide" || arm === "persistent-wide";
  return {
    targetIds: plan.providerIds.slice(0, distributed ? plan.providerIds.length : 1),
    cpus: plan.cpus * (wide ? plan.providerIds.length : 1),
    memoryMiB: plan.memoryMiB * (wide && plan.matchedControls ? plan.providerIds.length : 1),
  };
}

const positiveTime = (ms: number | null | undefined): ms is number => ms != null && Number.isFinite(ms) && ms > 0;

function validLifecycleTimes(timing: NonNullable<SpanBenchAttempt["lifecycle"]>, workMs: number | null, persistent: boolean) {
  return Number.isFinite(timing.openMs) && timing.openMs >= 0 && Number.isFinite(timing.closeMs) && timing.closeMs >= 0 &&
    positiveTime(timing.firstMs) && timing.firstMs === workMs && (!persistent || positiveTime(timing.steadyMs));
}

function missingRemoteJobs(plan: SpanPlan, records: SpanResult["records"]) {
  const placement = plan.remotePlacement;
  if (!placement) return [];
  return placement.jobs.filter(job => !records.some(record => record?.label === job &&
    record.argv0 === mixJobCommand(job)[0] && placement.providers.includes(record.provider?.id) &&
    record.exit && typeof record.exit === "object" && "status" in record.exit && record.exit.status === 0));
}

/** Failed attempts stay visible. A successful matched sample must carry its complete evidence shape. */
function isResumableSpanRun(run: SpanMeasurement, plan: SpanPlan) {
  if (run.exitCode !== 0 || run.errors.length > 0) return true;
  if (plan.remotePlacement && isDistributed(run.arm)) {
    if (!Array.isArray(run.records) || missingRemoteJobs(plan, run.records).length) return false;
    if (run.arm === "persistent-span" && (!Array.isArray(run.reuse?.steady?.records) ||
        missingRemoteJobs(plan, run.reuse.steady.records).length)) return false;
  }
  if (!plan.matchedControls || ["alone", "batch", "one", "wide"].includes(run.arm)) return true;
  const { targetIds, cpus, memoryMiB } = armAllocation(plan, run.arm);
  const count = targetIds.length;
  const { reuse, reservation } = run;
  const persistent = run.arm.startsWith("persistent-");
  if (!reuse || !reservation || !validLifecycleTimes(reuse, run.workMs, persistent) ||
      reservation.cpus !== cpus * count || reservation.memoryMiB !== memoryMiB * count ||
      !Array.isArray(reservation.members) || reservation.members.length !== count ||
      !Array.isArray(run.memberReceipts) || run.memberReceipts.length !== count ||
      !Array.isArray(reuse.bootIds) || reuse.bootIds.length !== count) return false;
  const { steady } = reuse;
  if (persistent || steady !== undefined) {
    if (!steady?.exit || typeof steady.exit !== "object" || !("status" in steady.exit) || steady.exit.status !== 0 ||
        !Array.isArray(steady.errors) || steady.errors.length || !Array.isArray(steady.hashes) ||
        !steady.hashes.every(hash => typeof hash?.path === "string") || !Array.isArray(steady.records) ||
        !steady.records.every(record => typeof record?.provider?.id === "string" && record.exit && typeof record.exit === "object")) return false;
  }
  const boots = parseSpanBoots(targetIds, run.agentDiagnostics);
  return boots !== undefined && boots.every(({ provider: { id }, bootId }) =>
    reuse.bootIds.some(item => item?.provider?.id === id && item.bootId === bootId) &&
    reservation.members.some(item => item?.provider?.id === id && item.cpus === cpus && item.memoryMiB === memoryMiB) &&
    run.memberReceipts.some(item => item?.provider?.id === id && item.onlineCpus === cpus));
}

function resumableProgress(progress: SpanProgress, plan: SpanPlan): SpanProgress {
  return {
    ...progress,
    warmup: progress.warmup.filter(run => isResumableSpanRun(run, plan)),
    runs: progress.runs.filter(run => isResumableSpanRun(run, plan)),
  };
}

/** The record in DIRECTORY that has this plan, finished or not. */
async function findSpanRecord(directory: string, plan: SpanPlan) {
  if (plan.schema !== 2 || !isSha256(plan.inputsSha256) || !plan.resumable) return undefined;
  const names = await readdir(directory).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const name of names.filter(name => /^span-.*\.json$/.test(name)).sort()) {
    const path = join(directory, name);
    const bytes = await readFile(path);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const decoded = decodeJsonText(text, { maxBytes: bytes.length, maxNodes: bytes.length });
    if (!decoded.ok) throw new Error(`Invalid Span benchmark record ${path}: ${decoded.error.message}`);
    const record = decoded.value;
    if (!record || typeof record !== "object" || !("plan" in record) || !sameSpanPlan(record.plan, plan)) continue;
    const { startedAt, complete, kernels, mix, warmup, runs } = record as Partial<SpanBenchmarkRecord>;
    if (typeof startedAt !== "string" || typeof complete !== "boolean" || !Array.isArray(kernels) || !Array.isArray(warmup) || !Array.isArray(runs) ||
        (mix !== undefined && !Array.isArray(mix.alone))) {
      throw new Error(`${path} has this benchmark's plan but not its run lists`);
    }
    const progress = { plan, startedAt, kernels, alone: mix?.alone ?? [], warmup, runs } satisfies SpanProgress;
    const resumable = resumableProgress(progress, plan);
    const evidenceComplete = resumable.warmup.length === progress.warmup.length && resumable.runs.length === progress.runs.length;
    return { path, complete: complete && evidenceComplete, progress: resumable };
  }
  return undefined;
}

export async function runSpanBenchmark(options: SpanBenchOptions & {
  warmup?: boolean;
  /** Mix only: run the batch arm in the first N measured rounds rather than all of them. */
  batchRounds?: number;
  previous?: SpanProgress;
  /** Stop after this many new runs. The record says how many remain. */
  maxRuns?: number;
  /** Measure only the missing runs of these arms ("alone" for solo jobs), taking the arms in this order. */
  only?: readonly string[];
  matchedControls?: boolean;
  onRun?(record: SpanBenchmarkRecord): Promise<void>;
}) {
  const { rounds, backend, cpus, root, work, workload, physicalHosts, providers, exporter, clientHost, signal, warmup: warm = true, previous } = options;
  const origin = providers[0];
  const mix = options.workload === "mix" ? options.work : undefined;
  const arms: readonly [Arm, ...Arm[]] = [...(mix ? mixArms : classicArms), ...(options.matchedControls ? controlArms : [])];
  const batchRounds = mix ? Math.min(options.batchRounds ?? rounds, rounds) : undefined;
  const plan = spanPlan({ ...options, ...(mix && { tier: mix.tier }),
    ...(batchRounds !== undefined && batchRounds < rounds && { batchRounds }), warmup: warm });
  if (previous && (!plan.resumable || !sameSpanPlan(previous.plan, plan))) {
    throw new Error("Cannot resume span runs with different or mutable workload and execution inputs.");
  }
  const hostByProvider = new Map(providers.map(({ id }, index) => [id, physicalHosts[index]!.id]));
  const remoteHosts = new Set(hostByProvider.values());
  remoteHosts.delete(physicalHosts[0]!.id);
  function hasCrossHostWork(records: SpanResult["records"]) {
    if (!remoteHosts.size) return false;
    const idle = new Set(remoteHosts);
    for (const { provider, exit, label } of records) {
      const host = hostByProvider.get(provider.id);
      if (!host || !("status" in exit) || exit.status !== 0) continue;
      if (mix && !mix.jobs.some(({ id }) => id !== "probe" && id === label)) continue;
      idle.delete(host);
    }
    return idle.size === 0;
  }
  function placementErrors(records: SpanResult["records"], phase = "") {
    const errors = missingRemoteJobs(plan, records).map(job => "Expected remote mix job: " + job);
    if (!hasCrossHostWork(records)) errors.push(`Expected successful ${phase}work on every remote physical host`);
    return errors;
  }
  const startedAt = previous?.startedAt ?? new Date().toISOString();
  const orders = Array.from({ length: rounds }, (_, index) => armOrder<Arm>(arms, index + 2)
    .filter(arm => arm !== "batch" || index < batchRounds!));
  const steps: SpanStep[] = [
    ...(mix?.jobs.map(({ id }): SpanStep => ({ phase: "alone", round: 0, arm: "alone", job: id })) ?? []),
    ...(warm ? arms.map((arm): SpanStep => ({ phase: "warmup", round: 0, arm })) : []),
    ...orders.flatMap((order, index) => order.map((arm): SpanStep => ({ phase: "runs", round: index + 1, arm }))),
  ];
  const kernels = new Set(previous?.kernels);
  function allocation(arm: Phase) {
    const { targetIds, cpus: count, memoryMiB } = armAllocation(plan, arm);
    return { targets: providers.slice(0, targetIds.length), count, memoryMiB, targetIds };
  }
  const validResumeEvidence = (run: SpanMeasurement) => isResumableSpanRun(run, plan);
  const done = {
    alone: [...previous?.alone ?? []],
    warmup: [...previous?.warmup ?? []].filter(validResumeEvidence),
    runs: [...previous?.runs ?? []].filter(validResumeEvidence),
  };
  const finished = (step: SpanStep) => done[step.phase].some(run => run.round === step.round && run.arm === step.arm && run.job === step.job);
  const batchSize = ({ cpus: jobCpus, memoryMiB }: SpanMix["jobs"][number]) => ({
    cpus: Math.min(cpus, jobCpus),
    ...(memoryMiB !== undefined && { memoryMiB }),
  });
  const limits = new Map(options.execution.providers.map(({ id, limits }) => [id, limits]));
  function shortages(provider: SpanProvider, count: number, memoryMiB: number) {
    const { cores, maxGuestMemoryMiB } = limits.get(provider.id)!;
    return [
      ...(count > cores ? [`${count} cores, ${cores} available`] : []),
      ...(memoryMiB > maxGuestMemoryMiB ? [`${memoryMiB} MiB of guest RAM, ${maxGuestMemoryMiB} MiB available`] : []),
    ];
  }
  function preflight(arm: Phase) {
    if (arm === "batch" && mix) {
      for (const job of mix.jobs) {
        const { cpus, memoryMiB = options.execution.memoryMiB } = batchSize(job);
        const missing = providers.map(provider => shortages(provider, cpus, Math.min(memoryMiB, options.execution.memoryMiB)));
        if (missing.every(items => items.length)) {
          throw new Error(`Span benchmark batch job ${job.id} cannot fit: ${providers.map(({ name }, index) =>
            `${name} needs ${missing[index]!.join(" and ")}`).join("; ")}.`);
        }
      }
      return;
    }
    const { targets, count, memoryMiB } = allocation(arm);
    for (const provider of targets) {
      const missing = shortages(provider, count, memoryMiB);
      if (missing.length) throw new Error(`Span benchmark arm ${arm} needs ${missing.join(" and ")} on provider ${provider.name}.`);
    }
  }
  const verified = (run: SpanMeasurement) => run.exitCode === 0 && !run.errors.length &&
    run.workMs !== null && Number.isFinite(run.workMs) && run.workMs >= 0 && validResumeEvidence(run);
  const baseline = new Map<string, number>();
  const learn = (run: SpanMeasurement) => {
    if (!verified(run)) return;
    for (const job of run.jobs ?? []) if (!job.errors.length && job.durationMs !== null) baseline.set(job.id, job.durationMs);
  };
  done.alone.forEach(learn);

  async function measure({ arm, round, job: solo }: SpanStep): Promise<SpanMeasurement> {
    const runDirectory = randomUUID();
    const directory = join(root, runDirectory);
    const output = join(directory, work.output);
    const guestDirectory = `${spanMount}/${runDirectory}`;
    const repeatDirectory = `${runDirectory}-steady`;
    const steady = join(root, repeatDirectory);
    const distributed = isDistributed(arm);
    const persistent = arm.startsWith("persistent-");
    const supervise = distributed || arm === "supervised" || arm === "supervised-wide" || persistent;
    const measured = mix && (solo ? mix.jobs.filter(job => job.id === solo) : mix.jobs);
    await mkdir(output, { recursive: true });
    try {
      const loadBefore = await options.sampleLoad();
      const start = performance.now();
      const environment = (path: string) => ({ FABRIC_SPAN_OUTPUT: `${path}/${work.output}`,
        ...(workload === "mix" && { FABRIC_SPAN_RUN: path, FABRIC_SPAN_PROBE_STOP: "" }) });
      const env = environment(guestDirectory);
      const { targets, count, memoryMiB, targetIds } = allocation(arm);
      const remoteTargets = targets.slice(1);
      const successfulRemote = ({ provider, exit }: SpanResult["records"][number]) =>
        "status" in exit && exit.status === 0 && remoteTargets.some(target => target.id === provider.id);
      const reservation = options.matchedControls && arm !== "batch" && !solo ? {
        cpus: count * targets.length, memoryMiB: memoryMiB * targets.length,
        members: targets.map(provider => ({ provider, cpus: count, memoryMiB })),
      } : undefined;
      if (persistent) await mkdir(join(steady, work.output), { recursive: true });
      const run = (members: SpanProvider[], cpus: number, command = work.command) => options.run({ providers: members, cpus, command, supervise, env,
        ...(reservation && { memoryMiB, matched: true as const }),
        ...(persistent && { repeat: { env: environment(`${spanMount}/${repeatDirectory}`) } }),
      });
      const dispatch = async (): Promise<PromiseSettledResult<SpanBenchAttempt>[]> => {
        if (arm === "batch" && options.workload === "mix") {
          const requests = options.work.jobs.map(job => ({
            command: mixJobCommand(job.id), ...batchSize(job), env,
          }));
          try {
            const batch = await options.runBatch(requests);
            if (batch.length !== requests.length) throw new Error("The batch did not return one outcome per job");
            return batch.map(value => ({ status: "fulfilled", value }));
          } catch (reason) {
            return requests.map(() => ({ status: "rejected", reason }));
          }
        }
        if (solo) return Promise.allSettled([run([origin], cpus, mixJobCommand(solo))]);
        const command = distributed && mix && plan.remotePlacement ? mixCommand(mix.jobs, plan.remotePlacement.jobs) : work.command;
        return Promise.allSettled([run(targets, count, command)]);
      };
      const attempts = await dispatch();
      signal.throwIfAborted();
      const wallMs = performance.now() - start;
      const loadAfter = await options.sampleLoad();
      const results = attempts.flatMap(attempt => attempt.status === "fulfilled" ? [attempt.value] : []);
      const roots = attempts.map(attempt => attempt.status === "fulfilled" ? attempt.value.exit : { error: String(attempt.reason) });
      const exitError = (exit: SpanResult["exit"]) => spanExitCode(exit) === 0 ? undefined
        : "error" in exit ? exit.error : `Guest exit ${spanExitCode(exit)}`;
      const errors = roots.flatMap(exit => exitError(exit) ?? []);
      for (const result of results) {
        if (result.error && !errors.includes(result.error)) errors.push(result.error);
        if (result.cleanup) errors.push(result.cleanup);
      }
      const members = results.flatMap(result => result.members);
      if (reservation) {
        for (const expected of reservation.members) {
          const matching = members.filter(member => member.provider.id === expected.provider.id);
          if (matching.length !== 1 || matching[0]?.onlineCpus !== expected.cpus) {
            errors.push(`${expected.provider.name} did not report ${expected.cpus} online vCPUs`);
          }
        }
        if (members.some(member => !targetIds.includes(member.provider.id))) errors.push("Unexpected matched Span member receipt");
      }
      const records = results.flatMap(result => result.records);
      const agentDiagnostics = results.flatMap(result => result.agentDiagnostics);
      for (const { warning } of members) if (warning) errors.push(warning);
      const workIntervals = results.flatMap(result => result.work && result.work.end >= result.work.start ? [result.work] : []);
      const workMs = workIntervals.length === attempts.length
        ? Math.max(...workIntervals.map(item => item.end)) - Math.min(...workIntervals.map(item => item.start)) : null;
      if (workMs === null && errors.length === 0) errors.push("Guest workload timing is missing");
      if (distributed) errors.push(...placementErrors(records));
      if (supervise && workload === "mix") {
        const finalTallyLine = /^fabric-span: member=(.+) spawned=\d+ supervised=\d+ exec-local=\d+ exec-remote=\d+ reasons=\S* outstanding=\d+$/;
        for (const provider of targets) {
          if (!agentDiagnostics.some(diagnostic =>
            diagnostic.provider.id === provider.id && finalTallyLine.exec(diagnostic.text)?.[1] === provider.name)) {
            errors.push(`Missing agent accounting from ${provider.name}`);
          }
        }
      }
      for (const member of members) {
        const image = member.backend;
        if (image) {
          const digest = image.kind === "native-vm" ? image.nativeLinuxImage : image.wasmKernel;
          kernels.add(digest);
          const planned = options.execution.providers.find(provider => provider.id === member.provider.id)?.backend;
          const expected = planned?.kind === "native-vm" ? planned.nativeLinuxImage : planned?.wasmKernel;
          if (planned?.kind !== image.kind || expected !== digest) errors.push(`Backend build changed for ${member.provider.name}`);
        }
      }
      const expected = solo ? new Map([...work.expected].filter(([path]) => path.startsWith(`${solo}/`))) : work.expected;
      const proof = await verify(output, { ...work, expected });
      const lifecycle = results[0]?.lifecycle;
      let reuse: SpanMeasurement["reuse"];
      if (options.matchedControls && supervise) {
        if (!lifecycle) errors.push("Missing matched Span lifecycle timings");
        else {
          const bootIds = parseSpanBoots(targetIds, agentDiagnostics);
          if (!bootIds) {
            errors.push("Matched Span arm did not prove a distinct boot for each member");
          }
          const { steady: repeated, ...timings } = lifecycle;
          reuse = { ...timings, bootIds: bootIds ?? [] };
          if (workMs !== null && !validLifecycleTimes(lifecycle, workMs, persistent)) errors.push("Invalid matched Span lifecycle timings");
          if (!repeated && persistent) errors.push("Persistent Span did not run the steady command");
          else if (repeated) {
            const verified = await verify(join(steady, work.output), { ...work, expected });
            const error = exitError(repeated.exit);
            const repeatedErrors = [...(error ? [error] : []), ...verified.issues.values()];
            if (distributed) repeatedErrors.push(...placementErrors(repeated.records, "steady "));
            const jobs = mix && await Promise.all(mix.jobs.map(async ({ id }) => ({
              id, ...await readMixObservation(steady, id, mix.tier, true),
            })));
            if (jobs) repeatedErrors.push(...jobs.flatMap(job => job.error ? [`${job.id}: ${job.error}`] : []));
            errors.push(...repeatedErrors.map(error => `Steady: ${error}`));
            reuse.steady = { ...repeated, hashes: verified.hashes, errors: repeatedErrors, ...(jobs && { jobs }) };
          }
        }
      }
      const rootStderr = results.flatMap(result => result.stderr ? [result.stderr] : []);
      const jobs = !measured ? undefined : await Promise.all(measured.map(async ({ id }, index): Promise<MixJobMeasurement> => {
        const observation = await readMixObservation(directory, id, mix!.tier, arm !== "alone" && arm !== "batch");
        const jobErrors = [...proof.issues].flatMap(([path, issue]) => path.startsWith(`${id}/`) ? [issue] : []);
        const outputCorrect = jobErrors.length === 0;
        if (observation.error) jobErrors.unshift(observation.error);
        const routed = records.filter(record => record.label === id);
        const completed = routed.filter(successfulRemote);
        const command = mixJobCommand(id)[0];
        const remoteRoot = completed.find(record => record.argv0 === command);
        const isolated = arm === "batch" || arm === "alone";
        const attempt = isolated ? attempts[index] : undefined;
        const outcome = attempt?.status === "fulfilled" ? attempt.value : undefined;
        const dispatchFailure = isolated && roots[index] && exitError(roots[index]);
        if (dispatchFailure) jobErrors.unshift(dispatchFailure);
        const main = arm === "batch" ? outcome?.provider : remoteRoot?.provider ?? (observation.status !== null ? origin : undefined);
        const placement = [...new Map([...(main ? [main] : []), ...completed.map(record => record.provider)].map(p => [p.id, p])).values()];
        return { ...observation, stderr: observation.stderr || outcome?.stderr || "", id, providers: placement,
          routed: routed.map(record => record.id), outputCorrect, slowdown: null, errors: jobErrors };
      }));
      const issues = new Set(proof.issues.values());
      const jobErrors = jobs?.flatMap(job => job.errors.flatMap(error => issues.has(error) ? [] : [`${job.id}: ${error}`])) ?? [];
      return { round, arm, ...(solo && { job: solo }), wallMs, workMs, workIntervals, roots, exitCode: roots.map(spanExitCode).find(code => code !== 0) ?? 0,
        ...(reservation && { reservation }), ...(reuse && { reuse }),
        records, memberReceipts: members, agentDiagnostics, hashes: proof.hashes,
        errors: [...errors, ...jobErrors, ...proof.issues.values()], loadBefore, loadAfter,
        ...(jobs && { jobs, probeOverlap: mixProbeOverlap(jobs), ...(rootStderr.length > 0 && { rootStderr }) }) };
    } finally {
      await Promise.all([directory, ...(persistent ? [steady] : [])].map(path => rm(path, { recursive: true, force: true })));
    }
  }

  function assemble(): SpanBenchmarkRecord {
    // --only can measure an arm before its solo runs, even across sessions.
    // Derive the ratios from all baselines known now without changing earlier progress snapshots.
    const withSlowdowns = (run: SpanMeasurement): SpanMeasurement => !run.jobs ? run : {
      ...run, jobs: run.jobs.map(job => {
        const alone = baseline.get(job.id);
        const slowdown = alone && job.durationMs !== null && !job.errors.length ? job.durationMs / alone : null;
        return { ...job, slowdown };
      }),
    };
    const runs = done.runs.map(withSlowdowns);
    const remaining = steps.filter(step => !finished(step)).length;
    const range = (samples: number[]) => samples.length ? [Math.min(...samples), Math.max(...samples)] : null;
    // A job counts in its arm whenever its own output and exit passed, even if another job in that run failed.
    const jobSummary = (group: SpanMeasurement[]) => mix?.jobs.map(({ id }) => {
      const observed = group.flatMap(run => run.jobs?.filter(job => job.id === id) ?? []);
      const passed = observed.filter(job => !job.errors.length);
      const durations = passed.flatMap(job => job.durationMs === null ? [] : [job.durationMs]);
      const slowdowns = passed.flatMap(job => job.slowdown === null ? [] : [job.slowdown]);
      const placements: Record<string, number> = {};
      for (const job of passed) for (const { name } of job.providers) placements[name] = (placements[name] ?? 0) + 1;
      const probes = passed.flatMap(job => job.probe ? [job.probe] : []);
      const percentile = (key: "p50Ms" | "p95Ms" | "p99Ms") => median(probes.map(probe => probe[key]));
      return { id, aloneMs: baseline.get(id) ?? null, passed: passed.length, failed: observed.length - passed.length,
        medianMs: median(durations), rangeMs: range(durations), medianSlowdown: median(slowdowns), slowdownRange: range(slowdowns), placements,
        ...(probes.length > 0 && { probe: { p50Ms: percentile("p50Ms"), p95Ms: percentile("p95Ms"), p99Ms: percentile("p99Ms"),
          worstP99Ms: Math.max(...probes.map(probe => probe.p99Ms)) } }) };
    });
    const counts = arms.map(arm => {
      const group = runs.filter(run => run.arm === arm);
      const passed = group.filter(verified);
      const samples = passed.flatMap(run => run.workMs === null ? [] : [run.workMs]);
      const jobs = jobSummary(group);
      return { arm, medianMs: median(samples), rangeMs: range(samples),
        files: passed.reduce((total, run) => total + run.hashes.length + (run.reuse?.steady?.hashes.length ?? 0), 0),
        errors: group.reduce((total, run) => total + run.errors.length, 0),
        ...(options.matchedControls && { medianSteadyMs: median(passed.flatMap(run => run.reuse?.steadyMs ?? [])) }),
        ...(jobs && { jobs }) };
    });
    function comparison(arm: Arm) {
      if (options.matchedControls && arm !== "wide") return null;
      const count = arm === "batch" ? batchRounds! : rounds;
      if (!count) return null;
      function matchedMedian(target: Arm) {
        if (warm && !done.warmup.some(run => run.arm === target && verified(run))) return null;
        const paired = runs.filter(run => run.arm === target && Number.isInteger(run.round) && run.round >= 1 && run.round <= count);
        if (paired.length !== count || new Set(paired.map(run => run.round)).size !== count || !paired.every(verified)) return null;
        return median(paired.map(run => run.workMs!));
      }
      const reference = matchedMedian("one"), measured = matchedMedian(arm);
      return reference && measured ? reference / measured : null;
    }
    const summary = counts.map(count => ({ ...count, speedupOverOne: comparison(count.arm) }));
    function provesOutput(hashes: SpanMeasurement["hashes"]) {
      if (hashes.length !== work.expected.size) return false;
      const byPath = new Map(hashes.map(proof => [proof.path, proof]));
      return [...work.expected].every(([path, expected]) => {
        const proof = byPath.get(path);
        return proof && (work.decode?.has(path) ? proof.decodedSha256 : proof.sha256) === expected;
      });
    }
    function matchedTime(run: SpanMeasurement, phase: MatchedComparison["phase"]) {
      const { reuse } = run;
      if (run.job !== undefined || !verified(run) || !reuse || !provesOutput(run.hashes)) return null;
      const distributed = isDistributed(run.arm);
      if (distributed && !hasCrossHostWork(run.records)) return null;
      if (phase === "cold") return positiveTime(run.workMs) ? run.workMs : null;
      const { firstMs, steadyMs, steady } = reuse;
      if (!positiveTime(firstMs) || !positiveTime(steadyMs) || !steady || spanExitCode(steady.exit) !== 0 ||
          steady.errors.length || !provesOutput(steady.hashes) || (distributed && !hasCrossHostWork(steady.records))) return null;
      return phase === "first" ? firstMs : steadyMs;
    }
    function controlMedian(target: Arm, phase: MatchedComparison["phase"]) {
      if (warm) {
        const warmups = done.warmup.filter(run => run.arm === target);
        const [warmup] = warmups;
        if (warmups.length !== 1 || warmup?.round !== 0 || matchedTime(warmup, phase) === null) return null;
      }
      const group = runs.filter(run => run.arm === target);
      if (group.length !== rounds || new Set(group.map(run => run.round)).size !== rounds ||
          group.some(run => !Number.isInteger(run.round) || run.round < 1 || run.round > rounds)) return null;
      const times = group.map(run => matchedTime(run, phase));
      return times.every(ms => ms !== null) ? median(times) : null;
    }
    const comparisons = options.matchedControls ? matchedComparisons.map((pair): MatchedComparison => {
      const referenceMs = controlMedian(pair.reference, pair.phase);
      const measuredMs = controlMedian(pair.arm, pair.phase);
      const ratio = referenceMs !== null && measuredMs !== null ? referenceMs / measuredMs : null;
      return { ...pair, referenceMs, measuredMs, speedup: positiveTime(ratio) ? ratio : null };
    }) : undefined;
    const distinct = new Set(physicalHosts.map(host => host.id)).size;
    const scope = `One ${backend} guest per span member on ${distinct} physical host${distinct === 1 ? "" : "s"}. The ${workload} workload writes and verifies ${work.expected.size} files through a shared Fabric export.`;
    const armMeasurements = {
      one: `The provider measures command execution in one ordinary ${cpus}-vCPU fleet guest on ${providers[0].name}.`,
      wide: `The provider measures command execution in one ordinary ${cpus * providers.length}-vCPU fleet guest on ${origin.name}.`,
      span: `The hub measures from dispatch of the supervised root on ${providers[0].name} to its exit frame, including remote placement and direct provider streams with ${providers.slice(1).map(p => p.name).join(", ")}.`,
      ...(workload === "mix" && {
        batch: "One fleet scheduler submission runs the independent jobs in separate guests. Work covers their observed boot and execution intervals. Wall time includes submission, boot and queueing.",
      }),
      ...(options.matchedControls && {
        one: "One ordinary guest. The client measures from its booted event through receipt collection.",
        wide: "One ordinary guest with the distributed arm's aggregate CPU and RAM. The client uses the same observation window as one.",
        span: "Cold distributed span. The client measures from all members ready through the first command's result.",
        supervised: "Cold one-member span matched to one for CPU and RAM, with the same supervision and scratch policy as span.",
        "supervised-wide": "Cold one-member span matched to span for total CPU and RAM.",
        "persistent-one": "One supervised guest with the distributed arm's per-member CPU and RAM runs first and steady commands before close.",
        "persistent-wide": "One aggregate-sized supervised guest runs first and steady commands before close.",
        "persistent-span": "Distributed supervised guests run first and steady commands before close.",
      }),
    };
    return { schema: 1, mode: "span", startedAt, plan, complete: remaining === 0, remaining, scope, network: distinct === 1 ? "local-socket" : "hardware",
      kernels: [...kernels].sort(), backend, workload, cpus, providers, physicalHosts, exporter, clientHost, armMeasurements,
      method: [options.method,
        warm ? `One warm-up per arm precedes the rotated measured orders (${orders.map(order => order.join(", ")).join(" / ")}).`
          : `No warm-up. Measured orders rotate (${orders.map(order => order.join(", ")).join(" / ")}).`,
        ...(plan.batchRounds ? [`The batch arm runs in the first ${plan.batchRounds} of the ${rounds} measured rounds.`] : []),
        "The span and persistent-span arms require each command to run a successful workload process on every selected physical host other than the origin.",
        "Work medians exclude the warm-up and invalid runs. Speedup over one divides the ordinary one-guest work median by the arm's work median. Both medians require successful warm-ups when enabled and all planned matching rounds.",
        "wallMs measures submission through receipt collection. Member timings include admission and boot observations, span agent delivery through hello, and provider timings.",
        ...(options.matchedControls ? [
          "Matched controls record requested per-member and aggregate CPU/RAM. Work durations use client timestamps, not clocks on different hosts.",
          "Ordinary guest timing starts at the client's booted event, which can include command startup; supervised timing starts at dispatch after readiness. Backend and agent timings are retained, not silently substituted.",
          "Each persistent sample opens once, verifies the first and steady commands in separate output trees, then closes. A resumed series opens fresh sessions for its next remaining samples.",
          "Matched comparisons divide supervised command medians for the cold, first and steady phases. Cold timing starts after readiness. The one-member reference uses either the same per-member CPU and RAM or the same aggregate CPU and RAM as the distributed arm.",
        ] : []),
        "Before and after each arm and each solo job, the client records 1-, 5-, and 15-minute load averages for the participating hosts.",
        "The record is rewritten after every run. A rerun with the same plan and output directory keeps the finished runs and measures the missing ones, so runs in one record may come from several client sessions.",
        ...(workload === "mix" ? [mixStartMethod,
          "By default each job runs alone first, in a fresh guest on the first member. Job setup and execution use that member's /proc/uptime. Slowdown compares execution durations whenever both samples are available, regardless of measurement order. The mix makespan includes setup.",
          mix?.tier === "real" ? "Real programs run in native guests with an offline tools image. Guest project setup creates the checkout and copies prepared dependencies onto the shared tree." : "The BusyBox fixture is a smoke test for the mix record and runs unchanged on both backends.",
          "The batch uses separate guests for the independent top-level jobs. It keeps a build's compile-and-run graph, the threads in one process, and the pipe-connected stages inside their submitting guest.",
          "Job placement combines a known or inferred job origin with its successful tagged hub records.",
          "The probe observes 50 ms monotonic deadlines until all other jobs exit on shared-guest arms, retaining at most 256 uniformly selected deadlines. Solo and batch probes have a fixed window so that a queued job cannot wait for an active probe to free its slot.",
          "Exporter-side setup, start and result file timestamps report approximate probe overlap with each job's setup and work, excluding admission and boot. Missing markers leave overlap unknown. Wake percentiles describe the probe's own window, not only active work.",
        ] : ["Span uses coherent mounts and shares one root process tree."]),
        "The export owner checks each output against its expected SHA-256. Compressed results also record the independent digest after decoding."],
      doesNotShow: ["Other workloads or backends.", "A physical network comparison when both providers are on the same host.",
        "Short bursts of competing host work and the cause of any performance gap across the different execution paths.",
        "The hub records the span root and routed processes. Direct origin execs have agent totals only. The mix attributes local activity at job level.",
        ...(workload === "mix" ? [
          "How the mix runs on guest-local storage. Every job's outputs, and the project checkout and node_modules of the install, build and test jobs, are on the shared export.",
          "A filesystem-only comparison: ordinary guests have private writable scratch; supervised members share writable scratch and seal their root.",
          "Which placement would be best. The span places individual execs and the batch places whole jobs.",
        ] : [])],
      ...(mix && { mix: { tier: mix.tier, inputHashes: mix.inputHashes, jobs: mix.jobs, alone: done.alone } }),
      ...(comparisons && { comparisons }),
      warmup: done.warmup.map(withSlowdowns), runs, summary };
  }

  const known = new Set<string>([...(mix ? ["alone"] : []), ...arms]);
  const unknown = options.only?.filter(arm => !known.has(arm));
  if (unknown?.length) throw new Error(`Unknown arm ${unknown.join(", ")}. This benchmark has ${[...known].join(", ")}.`);
  const order = options.only ? options.only.flatMap(arm => steps.filter(step => step.arm === arm)) : steps;
  const pending = [...new Set(order)].filter(step => !finished(step)).slice(0, options.maxRuns);
  signal.throwIfAborted();
  for (const arm of new Set(pending.map(step => step.arm))) preflight(arm);
  for (const step of pending) {
    signal.throwIfAborted();
    const run = await measure(step);
    done[step.phase].push(run);
    if (step.phase === "alone") learn(run);
    await options.onRun?.(assemble());
  }
  return assemble();
}

export interface SpanBenchmarkRecord {
  schema: number; mode: "span"; startedAt: string; plan: SpanPlan; complete: boolean; remaining: number; scope: string;
  network: "local-socket" | "hardware"; kernels: string[]; backend: Backend; workload: string; cpus: number;
  providers: readonly SpanProvider[]; physicalHosts: readonly MachineIdentity[]; exporter: { providerId: string; host: MachineIdentity };
  clientHost: MachineIdentity; armMeasurements: Record<string, string>; method: string[]; doesNotShow: string[];
  mix?: { tier: MixTier; inputHashes: SpanMix["inputHashes"]; jobs: SpanMix["jobs"]; alone: SpanMeasurement[] };
  comparisons?: MatchedComparison[];
  warmup: SpanMeasurement[]; runs: SpanMeasurement[];
  summary: { arm: Arm; medianMs: number | null; rangeMs: number[] | null; files: number; errors: number; speedupOverOne: number | null; medianSteadyMs?: number | null;
    jobs?: { id: MixJob; aloneMs: number | null; passed: number; failed: number; medianMs: number | null; rangeMs: number[] | null;
      medianSlowdown: number | null; slowdownRange: number[] | null; placements: Record<string, number>;
      probe?: { p50Ms: number | null; p95Ms: number | null; p99Ms: number | null; worstP99Ms: number } }[] }[];
}

/** Completing every planned run does not erase a failed measured, warm-up or solo run. */
export function spanExitStatusFor(progress: Pick<SpanProgress, "alone" | "warmup" | "runs">): 0 | 1 {
  return [...progress.warmup, ...progress.runs, ...progress.alone].some(run => run.errors.length > 0 || run.exitCode !== 0) ? 1 : 0;
}

/** The record for PLAN in DIRECTORY: its finished runs, and a writer that keeps replacing that one file. */
export async function openSpanRecord(directory: string, plan: SpanPlan) {
  const found = await findSpanRecord(directory, plan);
  let path = found?.path;
  return { complete: found?.complete ?? false, exitStatus: found ? spanExitStatusFor(found.progress) : 0,
    ...(found && { previous: found.progress }), path: () => path,
    async write(record: SpanBenchmarkRecord) {
      if (!sameSpanPlan(record.plan, plan)) throw new Error("Cannot write a span record into a different benchmark plan.");
      path = await (path ? replaceBenchmarkFile(record, path) : writeBenchmarkFile(record, directory));
      return path;
    } };
}

export function formatSpanReport(record: SpanBenchmarkRecord) {
  const referenceLabel = record.plan.matchedControls ? "one (ordinary guest first command)" : "one";
  const arms = record.summary.flatMap(({ arm, medianMs, rangeMs, speedupOverOne, files, errors, jobs = [], medianSteadyMs }) => {
    const work = medianMs === null ? "no passing runs" : `${medianMs.toFixed(2)} ms work median · ${rangeMs!.map(ms => ms.toFixed(2)).join(" to ")} ms range`;
    const ratio = speedupOverOne === null ? "" : ` · ${speedupOverOne.toFixed(2)}x over ${referenceLabel}`;
    const steady = medianSteadyMs == null ? "" : ` · ${medianSteadyMs.toFixed(2)} ms steady median`;
    return [`${arm}  ${work}${steady}${ratio} · ${files} verified files · ${errors} errors`, ...jobs.map(job => {
      const time = job.medianMs === null ? "no passing runs" : `${(job.medianMs / 1000).toFixed(1)} s median`;
      const slowdown = job.medianSlowdown === null ? "" : ` · ${job.medianSlowdown.toFixed(2)}x alone`;
      const probe = job.probe ? ` · late p50 ${job.probe.p50Ms!.toFixed(2)} p95 ${job.probe.p95Ms!.toFixed(2)} p99 ${job.probe.p99Ms!.toFixed(2)} ms` : "";
      const where = Object.entries(job.placements).map(([name, count]) => `${name} ${count}`).join(", ");
      return `  ${job.id}  ${time}${slowdown}${probe} · ${where || "not placed"} · ${job.failed} failed`;
    })];
  });
  if (record.comparisons) {
    const time = (ms: number | null) => ms === null ? "unavailable" : `${ms.toFixed(2)} ms`;
    for (const { reference, arm, phase, referenceMs, measuredMs, speedup } of record.comparisons) {
      const capacity = reference.endsWith("-wide") ? "equal aggregate CPU and RAM" : `span has ${record.providers.length}x aggregate CPU and RAM`;
      const ratio = speedup === null ? "speedup unavailable" : `${speedup.toFixed(2)}x speedup`;
      arms.push(`${phase} ${reference} vs ${arm} · ${capacity} · ${time(referenceMs)} vs ${time(measuredMs)} · ${ratio}`);
    }
  }
  const warmupErrors = record.warmup.reduce((total, run) => total + run.errors.length, 0);
  const soloErrors = record.mix?.alone.reduce((total, run) => total + run.errors.length, 0);
  if (soloErrors) arms.push(`Solo jobs recorded ${soloErrors} errors`);
  if (!record.complete) arms.push(`${record.remaining} planned runs remain. Run the same command with the same output directory to continue.`);
  if (warmupErrors) arms.push(`Warm-up recorded ${warmupErrors} errors`);
  return arms.join("\n");
}
