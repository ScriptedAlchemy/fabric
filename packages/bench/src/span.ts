import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip, createZstdDecompress } from "node:zlib";
import type { SpanMemberReceipt, SpanProvider, SpanResult } from "@fabric/client/span";
import { membershipWire } from "@fabric/contract/membership";
import { spanExitCode } from "@fabric/contract/span";
import { armOrder, hash, isSha256 } from "./derive.ts";
import { writeBenchmarkFile } from "./record.ts";
import { mixCommand, mixJobCommand, mixStartMethod, readMixObservation, spanMount } from "./span-mix.ts";
import type { MixJob, SpanMix } from "./span-mix.ts";
import type { HostLoad, MachineIdentity } from "./types.ts";

export { mixJobs, mixProcessLabel, prepareSpanMix, spanMount } from "./span-mix.ts";
export type { MixTier } from "./span-mix.ts";

const classicArms = ["one", "double", "span", "split"] as const;
const mixArms = ["one", "wide", "span", "batch", "span-staggered"] as const;
type Arm = typeof classicArms[number] | typeof mixArms[number];
type Phase = Arm | "alone";
type Backend = "wasm" | "native-vm";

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
  if [ "$(( (i - 1) % FABRIC_SPAN_SHARD_COUNT ))" -eq "$FABRIC_SPAN_SHARD_INDEX" ]; then
    /bin/sh -ec '${hashJob}' fabric-span-job "$i" "$2" &
    pids="$pids $!"
  fi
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
  sampleLoad(): Promise<SpanHostLoad[]>;
  /** Resolves when the client may start guests, so a run never starts inside another measurement's window. */
  waitForTurn?(): Promise<void>;
  run(request: SpanBenchRun & { providers: SpanProvider[]; supervise: boolean }): Promise<SpanBenchAttempt>;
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
}

interface MixJobMeasurement extends Awaited<ReturnType<typeof readMixObservation>> {
  id: MixJob;
  providers: SpanProvider[];
  routed: string[];
  slowdown: number | null;
  outputCorrect: boolean;
  loadBefore?: SpanHostLoad[];
  loadAfter?: SpanHostLoad[];
  errors: string[];
}

interface SpanMeasurement {
  round: number;
  arm: Phase;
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
}

function median(samples: number[]) {
  samples.sort((a, b) => a - b);
  const left = samples[Math.floor((samples.length - 1) / 2)];
  const right = samples[Math.floor(samples.length / 2)];
  return left === undefined || right === undefined ? null : left + (right - left) / 2;
}

export async function runSpanBenchmark(options: SpanBenchOptions) {
  const { rounds, backend, cpus, root, work, workload, physicalHosts, providers, exporter, clientHost, signal } = options;
  const origin = providers[0];
  const mix = options.workload === "mix" ? options.work : undefined;
  const arms = mix ? mixArms : classicArms;
  const startedAt = new Date().toISOString();
  const distinct = new Set(physicalHosts.map(host => host.id)).size;
  const scope = `One ${backend} guest per span member on ${distinct} physical host${distinct === 1 ? "" : "s"}. The ${workload} workload writes and verifies ${work.expected.size} files through a shared Fabric export.`;
  const orders = Array.from({ length: rounds }, (_, index) => armOrder<Arm>(arms, index + 2));
  const kernels = new Set<string>();
  const batchCpus = (jobCpus: number) => {
    if (backend === "native-vm" && jobCpus === 1 && cpus > 1) return 2; // TEMPORARY: a one-vCPU native guest hangs when its first command is a program on the export. Delete this line with that fix.
    return Math.min(cpus, jobCpus);
  };
  const baseline = new Map<string, number>();
  async function runRound(order: readonly Phase[], round: number) {
    const runs: SpanMeasurement[] = [];
    for (const arm of order) {
      signal.throwIfAborted();
      const runDirectory = randomUUID();
      const directory = join(root, runDirectory);
      const output = join(directory, work.output);
      const guestDirectory = `${spanMount}/${runDirectory}`;
      const supervise = arm === "span" || arm === "span-staggered";
      await mkdir(output, { recursive: true });
      try {
        await options.waitForTurn?.();
        const loadBefore = await options.sampleLoad();
        const start = performance.now();
        const env = { FABRIC_SPAN_OUTPUT: `${guestDirectory}/${work.output}`,
          ...(workload === "mix" && { FABRIC_SPAN_RUN: guestDirectory }) };
        const run = (members: SpanProvider[], count: number, command = work.command, shardIndex = 0, shardCount = 1) => options.run({
          providers: members, cpus: count, command, supervise,
          env: { ...env, FABRIC_SPAN_SHARD_INDEX: String(shardIndex), FABRIC_SPAN_SHARD_COUNT: String(shardCount) },
        });
        const soloLoads = new Map<MixJob, { loadBefore: SpanHostLoad[]; loadAfter: SpanHostLoad[] }>();
        let attempts: PromiseSettledResult<SpanBenchAttempt>[];
        if (arm === "batch" && options.workload === "mix") {
          const requests = options.work.jobs.map(job => ({
            command: mixJobCommand(job.id), cpus: batchCpus(job.cpus), env,
            ...(job.memoryMiB !== undefined && { memoryMiB: job.memoryMiB }),
          }));
          try {
            const batch = await options.runBatch(requests);
            if (batch.length !== requests.length) throw new Error("The batch did not return one outcome per job");
            attempts = batch.map(value => ({ status: "fulfilled", value }));
          } catch (reason) {
            attempts = requests.map(() => ({ status: "rejected", reason }));
          }
        } else if (mix && arm === "alone") {
          attempts = [];
          for (const job of mix.jobs) {
            signal.throwIfAborted();
            await options.waitForTurn?.();
            const loadBefore = await options.sampleLoad();
            const [attempt] = await Promise.allSettled([run([origin], cpus, mixJobCommand(job.id))]);
            attempts.push(attempt);
            signal.throwIfAborted();
            soloLoads.set(job.id, { loadBefore, loadAfter: await options.sampleLoad() });
          }
        } else {
          const command = mix && arm === "span-staggered" ? mixCommand(mix.jobs, "staggered") : work.command;
          const count = arm === "double" || arm === "wide" ? cpus * providers.length : cpus;
          attempts = await Promise.allSettled(arm === "split"
            ? providers.map((p, shard) => run([p], cpus, command, shard, providers.length))
            : [run(supervise ? [...providers] : [origin], count, command)]);
        }
        signal.throwIfAborted();
        const wallMs = performance.now() - start;
        const loadAfter = await options.sampleLoad();
        const results = attempts.flatMap(attempt => attempt.status === "fulfilled" ? [attempt.value] : []);
        const roots = attempts.map(attempt => attempt.status === "fulfilled" ? attempt.value.exit : { error: String(attempt.reason) });
        const exitError = (exit: SpanResult["exit"]) => spanExitCode(exit) === 0 ? undefined
          : "error" in exit ? exit.error : `Guest exit ${spanExitCode(exit)}`;
        const errors = roots.flatMap(exit => exitError(exit) ?? []);
        const members = results.flatMap(result => result.members);
        const records = results.flatMap(result => result.records);
        const agentDiagnostics = results.flatMap(result => result.agentDiagnostics);
        for (const { warning } of members) if (warning) errors.push(warning);
        const workIntervals = results.flatMap(result => result.work && result.work.end >= result.work.start ? [result.work] : []);
        const workMs = workIntervals.length === attempts.length
          ? Math.max(...workIntervals.map(item => item.end)) - Math.min(...workIntervals.map(item => item.start)) : null;
        if (workMs === null && errors.length === 0) errors.push("Guest workload timing is missing");
        if (supervise && !records.some(record => record.provider.id !== origin.id && !("error" in record.exit))) {
          errors.push(`No process ran on ${providers.slice(1).map(p => p.name).join(", ")}`);
        }
        if (supervise && workload === "mix") {
          for (const provider of providers) {
            if (!agentDiagnostics.some(diagnostic => diagnostic.provider.id === provider.id)) {
              errors.push(`Missing agent accounting from ${provider.name}`);
            }
          }
        }
        for (const member of members) {
          const image = member.backend;
          if (image) kernels.add(image.kind === "native-vm" ? image.nativeLinuxImage : image.wasmKernel);
        }
        const proof = await verify(output, work);
        const rootStderr = results.flatMap(result => result.stderr ? [result.stderr] : []);
        const jobs = !mix ? undefined : await Promise.all(mix.jobs.map(async ({ id }, index): Promise<MixJobMeasurement> => {
          const observation = await readMixObservation(directory, id, mix.tier);
          const jobErrors = [...proof.issues].flatMap(([path, issue]) => path.startsWith(`${id}/`) ? [issue] : []);
          const outputCorrect = jobErrors.length === 0;
          if (observation.error) jobErrors.unshift(observation.error);
          const routed = records.filter(record => record.label === id);
          const completed = routed.filter(record => !("error" in record.exit));
          const command = mixJobCommand(id)[0];
          const remoteRoot = completed.find(record => record.argv0 === command);
          const isolated = arm === "batch" || arm === "alone";
          const attempt = isolated ? attempts[index] : undefined;
          const outcome = attempt?.status === "fulfilled" ? attempt.value : undefined;
          const dispatchFailure = isolated && roots[index] && exitError(roots[index]);
          if (dispatchFailure) jobErrors.unshift(dispatchFailure);
          const main = arm === "batch" ? outcome?.provider : remoteRoot?.provider ?? (observation.status !== null ? origin : undefined);
          const placement = [...new Map([...(main ? [main] : []), ...completed.map(record => record.provider)].map(p => [p.id, p])).values()];
          const alone = baseline.get(id);
          if (arm === "alone" && !jobErrors.length && observation.durationMs !== null) baseline.set(id, observation.durationMs);
          return { ...observation, ...soloLoads.get(id), stderr: observation.stderr || outcome?.stderr || "", id, providers: placement,
            routed: routed.map(record => record.id), outputCorrect,
            slowdown: alone && observation.durationMs !== null && !jobErrors.length ? observation.durationMs / alone : null, errors: jobErrors };
        }));
        const issues = new Set(proof.issues.values());
        const jobErrors = jobs?.flatMap(job => job.errors.flatMap(error => issues.has(error) ? [] : [`${job.id}: ${error}`])) ?? [];
        runs.push({ round, arm, wallMs, workMs, workIntervals, roots, exitCode: roots.map(spanExitCode).find(code => code !== 0) ?? 0,
          records, memberReceipts: members, agentDiagnostics, hashes: proof.hashes,
          errors: [...errors, ...jobErrors, ...proof.issues.values()], loadBefore, loadAfter,
          ...(jobs && { jobs, ...(rootStderr.length > 0 && { rootStderr }) }) });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
    return runs;
  }
  const alone = workload === "mix" ? (await runRound(["alone"], 0))[0] : undefined;
  const warmup = await runRound(arms, 0);
  const runs: SpanMeasurement[] = [];
  for (const [index, order] of orders.entries()) runs.push(...await runRound(order, index + 1));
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
    const passed = group.filter(run => !run.errors.length);
    const samples = passed.flatMap(run => run.workMs === null ? [] : [run.workMs]);
    const jobs = jobSummary(group);
    return { arm, medianMs: median(samples), rangeMs: range(samples),
      files: passed.reduce((total, run) => total + run.hashes.length, 0), errors: group.reduce((total, run) => total + run.errors.length, 0),
      ...(jobs && { jobs }) };
  });
  const one = counts[0]!.medianMs;
  const summary = counts.map(count => ({ ...count,
    speedupOverOne: one === null || !count.medianMs ? null : one / count.medianMs }));
  const armMeasurements = {
    one: `The provider measures command execution in one ordinary ${cpus}-vCPU fleet guest on ${providers[0].name}.`,
    double: `The provider measures command execution in one ordinary ${cpus * 2}-vCPU fleet guest on ${providers[0].name}.`,
    span: `The hub measures from dispatch of the supervised root on ${providers[0].name} to its exit frame, including remote placement and stream relay through ${providers.slice(1).map(p => p.name).join(", ")}.`,
    ...(workload === "mix" && {
      wide: `The provider measures command execution with ${cpus * providers.length} vCPUs on ${origin.name}.`,
      "span-staggered": "The hub times the same span with staggered starts, including the gaps.",
      batch: "One fleet scheduler submission runs the independent jobs in separate guests. Work covers their observed boot and execution intervals. Wall time includes submission, boot and queueing.",
    }),
    split: "Two ordinary fleet guests run static shards independently, measured from the first observed booted event to the latest estimated end of either shard using its observed boot and provider-measured command duration.",
  };
  return { schema: 1, mode: "span", startedAt, scope, network: distinct === 1 ? "local-socket" : "hardware", kernels: [...kernels].sort(), backend, workload, cpus, providers, physicalHosts,
    exporter, clientHost, armMeasurements,
    method: [options.method, `One warm-up per arm precedes the rotated measured orders (${orders.map(order => order.join(", ")).join(" / ")}).`,
      "Work medians exclude the warm-up and invalid runs. Each speedup divides the one work median by the arm's work median.",
      "wallMs measures submission through receipt collection. Member timings include admission and boot observations, span agent delivery through hello, and provider timings.",
      "Before and after each arm, the client records 1-, 5-, and 15-minute load averages for the participating hosts.",
      ...(options.waitForTurn ? ["Before each arm and each solo job, the client waits while the --wait-while file exists."] : []),
      ...(workload === "mix" ? [mixStartMethod,
        "Each job runs alone first, in a fresh guest on the first member. Job setup and execution use that member's /proc/uptime. Slowdown compares execution durations. The mix makespan includes setup.",
        mix?.tier === "real" ? "Real programs run in native guests with an offline tools image. Guest project setup creates the checkout and copies prepared dependencies onto the shared tree." : "The BusyBox fixture is a smoke test for the mix record and runs unchanged on both backends.",
        "The batch uses separate guests for the independent top-level jobs. It keeps a build's compile-and-run graph, the threads in one process, and the pipe-connected stages inside their submitting guest.",
        ...(batchCpus(1) > 1 ? ["Temporary: the native batch gives each one-vCPU job two vCPUs, because a one-vCPU native guest hangs when its first command is a program on the export."] : []),
        "Job placement combines a known or inferred job origin with its successful tagged hub records. The probe records positive lateness against absolute 50 ms monotonic deadlines.",
      ] : ["Split assigns fixed shards without supervision or output relay. Span uses coherent mounts and shares one root process tree."]),
      "The export owner checks each output against its expected SHA-256. Compressed results also record the independent digest after decoding."],
    doesNotShow: ["Other workloads or backends.", "A physical network comparison when both providers are on the same host.",
      "Short bursts of competing host work and the cause of any performance gap across the different execution paths.",
      "The hub records the span root and routed processes. Direct origin execs have agent totals only. The mix attributes local activity at job level.",
      ...(workload === "mix" ? [
        "How the mix runs on guest-local storage. Every job's outputs, and the project checkout and node_modules of the install, build and test jobs, are on the shared export.",
        "How the jobs run when no guest has a private writable root. Each member here has its own root and /tmp.",
        "Which placement would be best. The span places individual execs and the batch places whole jobs.",
      ] : [])],
    ...(alone && mix && { mix: { tier: mix.tier, inputHashes: mix.inputHashes, jobs: mix.jobs, alone } }),
    warmup, runs, summary };
}

export type SpanBenchmarkRecord = Awaited<ReturnType<typeof runSpanBenchmark>>;

export function writeSpanRecord(record: SpanBenchmarkRecord, directory: string) {
  return writeBenchmarkFile(record, directory);
}

export function formatSpanReport(record: SpanBenchmarkRecord) {
  const arms = record.summary.flatMap(({ arm, medianMs, rangeMs, speedupOverOne, files, errors, jobs = [] }) => {
    const work = medianMs === null ? "no passing runs" : `${medianMs.toFixed(2)} ms work median · ${rangeMs!.map(ms => ms.toFixed(2)).join(" to ")} ms range`;
    const ratio = speedupOverOne === null ? "" : ` · ${speedupOverOne.toFixed(2)}x over one`;
    return [`${arm}  ${work}${ratio} · ${files} verified files · ${errors} errors`, ...jobs.map(job => {
      const time = job.medianMs === null ? "no passing runs" : `${(job.medianMs / 1000).toFixed(1)} s median`;
      const slowdown = job.medianSlowdown === null ? "" : ` · ${job.medianSlowdown.toFixed(2)}x alone`;
      const probe = job.probe ? ` · late p50 ${job.probe.p50Ms!.toFixed(2)} p95 ${job.probe.p95Ms!.toFixed(2)} p99 ${job.probe.p99Ms!.toFixed(2)} ms` : "";
      const where = Object.entries(job.placements).map(([name, count]) => `${name} ${count}`).join(", ");
      return `  ${job.id}  ${time}${slowdown}${probe} · ${where || "not placed"} · ${job.failed} failed`;
    })];
  });
  const warmupErrors = record.warmup.reduce((total, run) => total + run.errors.length, 0);
  if (record.mix?.alone.errors.length) arms.push(`Solo jobs recorded ${record.mix.alone.errors.length} errors`);
  if (warmupErrors) arms.push(`Warm-up recorded ${warmupErrors} errors`);
  return arms.join("\n");
}
