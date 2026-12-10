import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { SpanMemberReceipt, SpanProvider, SpanResult } from "@fabric/client/span";
import { membershipWire } from "@fabric/contract/membership";
import { spanExitCode } from "@fabric/contract/span";
import { armOrder, hash, isSha256 } from "./derive.ts";
import { writeBenchmarkFile } from "./record.ts";
import type { HostLoad, MachineIdentity } from "./types.ts";

const arms = ["one", "double", "span", "split"] as const;
type Arm = typeof arms[number];
type Pair<T> = readonly [T, T];
type Backend = "wasm" | "native-vm";

export const spanMount = "/span-bench";
export const hashJobs = 80;

export interface SpanWork {
  command: readonly [string, ...string[]];
  expected: ReadonlyMap<string, string>;
  output: string;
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

async function fileHash(path: string) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}

async function verify(directory: string, expected: ReadonlyMap<string, string>) {
  const errors: string[] = [];
  const hashes: { path: string; sha256: string }[] = [];
  const seen = new Set<string>();
  async function visit(relative: string) {
    const entries = await readdir(join(directory, relative), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await visit(path);
      } else if (entry.isFile()) {
        seen.add(path);
        const sha256 = await fileHash(join(directory, path));
        hashes.push({ path, sha256 });
        if (!expected.has(path)) errors.push(`Unexpected output ${path}`);
        else if (sha256 !== expected.get(path)) errors.push(`SHA-256 mismatch for ${path}`);
      } else errors.push(`Output ${path} is not a regular file`);
    }
  }
  await visit("");
  for (const path of expected.keys()) if (!seen.has(path)) errors.push(`Missing output ${path}`);
  return { hashes, errors };
}

interface SpanBenchOptions {
  rounds: number;
  cpus: number;
  root: string;
  backend: Backend;
  providers: Pair<SpanProvider>;
  workload: "hash" | "command";
  work: SpanWork;
  method: string;
  physicalHosts: Pair<MachineIdentity>;
  exporter: { providerId: string; host: MachineIdentity };
  clientHost: MachineIdentity;
  sampleLoad(): Promise<SpanHostLoad[]>;
  run(request: { providers: SpanProvider[]; cpus: number; command: SpanWork["command"]; env: Record<string, string>; supervise: boolean }): Promise<SpanBenchAttempt>;
  signal: AbortSignal;
}

interface SpanHostLoad extends HostLoad {
  hostId: string;
}

export interface SpanBenchAttempt extends SpanResult {
  work?: { start: number; end: number };
  agentDiagnostics: { provider: SpanProvider; text: string }[];
}

interface SpanMeasurement {
  round: number;
  arm: Arm;
  wallMs: number;
  workMs: number | null;
  workIntervals: NonNullable<SpanBenchAttempt["work"]>[];
  exitCode: number;
  roots: SpanResult["exit"][];
  records: SpanResult["records"];
  memberReceipts: SpanMemberReceipt[];
  agentDiagnostics: SpanBenchAttempt["agentDiagnostics"];
  hashes: Awaited<ReturnType<typeof verify>>["hashes"];
  errors: string[];
  loadBefore: SpanHostLoad[];
  loadAfter: SpanHostLoad[];
}

function median(samples: number[]) {
  samples.sort((a, b) => a - b);
  const left = samples[Math.floor((samples.length - 1) / 2)];
  const right = samples[Math.floor(samples.length / 2)];
  return left === undefined || right === undefined ? null : left + (right - left) / 2;
}

export async function runSpanBenchmark(options: SpanBenchOptions) {
  const { rounds, backend, cpus, root, work, workload, physicalHosts, providers, exporter, clientHost, signal } = options;
  const startedAt = new Date().toISOString();
  const distinct = new Set(physicalHosts.map(host => host.id)).size;
  const scope = `One ${backend} guest per participating provider on ${distinct} physical host${distinct === 1 ? "" : "s"}. The ${workload} workload writes and verifies ${work.expected.size} files through a shared Fabric export.`;
  const orders = Array.from({ length: rounds }, (_, index) => armOrder(arms, index + 2));
  const kernels = new Set<string>();
  async function runRound(order: readonly Arm[], round: number) {
    const runs: SpanMeasurement[] = [];
    for (const arm of order) {
      signal.throwIfAborted();
      const runDirectory = randomUUID();
      const output = join(root, runDirectory, work.output);
      await mkdir(output, { recursive: true });
      try {
        const loadBefore = await options.sampleLoad();
        const start = performance.now();
        const run = (providers: SpanProvider[], count: number, shardIndex: number, shardCount: number) => options.run({
          providers, cpus: count, command: work.command, supervise: arm === "span",
          env: { FABRIC_SPAN_OUTPUT: `${spanMount}/${runDirectory}/${work.output}`,
            FABRIC_SPAN_SHARD_INDEX: String(shardIndex), FABRIC_SPAN_SHARD_COUNT: String(shardCount) },
        });
        const attempts = await Promise.allSettled(arm === "split"
          ? providers.map((p, shard) => run([p], cpus, shard, providers.length))
          : [run(arm === "span" ? [...providers] : [providers[0]], arm === "double" ? cpus * 2 : cpus, 0, 1)]);
        signal.throwIfAborted();
        const wallMs = performance.now() - start;
        const loadAfter = await options.sampleLoad();
        const results = attempts.flatMap(attempt => attempt.status === "fulfilled" ? [attempt.value] : []);
        const roots = attempts.map(attempt => attempt.status === "fulfilled" ? attempt.value.exit : { error: String(attempt.reason) });
        const errors = roots.flatMap(exit => spanExitCode(exit) === 0 ? [] : ["error" in exit ? exit.error : `Guest exit ${spanExitCode(exit)}`]);
        const members = results.flatMap(result => result.members);
        const records = results.flatMap(result => result.records);
        for (const { warning } of members) if (warning) errors.push(warning);
        const workIntervals = results.flatMap(result => result.work && result.work.end >= result.work.start ? [result.work] : []);
        const workMs = workIntervals.length === attempts.length
          ? Math.max(...workIntervals.map(item => item.end)) - Math.min(...workIntervals.map(item => item.start)) : null;
        if (workMs === null && errors.length === 0) errors.push("Guest workload timing is missing");
        if (arm === "span" && !records.some(record => record.provider.id === providers[1].id && !("error" in record.exit))) {
          errors.push(`No process ran on ${providers[1].name}`);
        }
        for (const member of members) {
          const image = member.backend;
          if (image) kernels.add(image.kind === "native-vm" ? image.nativeLinuxImage : image.wasmKernel);
        }
        const proof = await verify(output, work.expected);
        runs.push({ round, arm, wallMs, workMs, workIntervals, roots, exitCode: roots.map(spanExitCode).find(code => code !== 0) ?? 0,
          records, memberReceipts: members,
          agentDiagnostics: results.flatMap(result => result.agentDiagnostics),
          hashes: proof.hashes, errors: [...errors, ...proof.errors], loadBefore, loadAfter });
      } finally {
        await rm(join(root, runDirectory), { recursive: true, force: true });
      }
    }
    return runs;
  }
  const warmup = await runRound(arms, 0);
  const runs: SpanMeasurement[] = [];
  for (const [index, order] of orders.entries()) runs.push(...await runRound(order, index + 1));
  const counts = arms.map(arm => {
    const group = runs.filter(run => run.arm === arm);
    const passed = group.filter(run => !run.errors.length);
    const samples = passed.flatMap(run => run.workMs === null ? [] : [run.workMs]);
    return { arm, medianMs: median(samples), rangeMs: samples.length ? [Math.min(...samples), Math.max(...samples)] : null,
      files: passed.reduce((total, run) => total + run.hashes.length, 0), errors: group.reduce((total, run) => total + run.errors.length, 0) };
  });
  const one = counts[0]!.medianMs;
  const summary = counts.map(count => ({ ...count,
    speedupOverOne: one === null || !count.medianMs ? null : one / count.medianMs }));
  const armMeasurements = {
    one: `The provider measures command execution in one ordinary ${cpus}-vCPU fleet guest on ${providers[0].name}.`,
    double: `The provider measures command execution in one ordinary ${cpus * 2}-vCPU fleet guest on ${providers[0].name}.`,
    span: `The hub measures from dispatch of the supervised root on ${providers[0].name} to its exit frame, including remote placement and stream relay through ${providers[1].name}.`,
    split: "Two ordinary fleet guests run static shards independently, measured from the first observed booted event to the latest estimated end of either shard using its observed boot and provider-measured command duration.",
  };
  return { schema: 1, mode: "span", startedAt, scope, network: distinct === 1 ? "local-socket" : "hardware", kernels: [...kernels].sort(), backend, workload, cpus, providers, physicalHosts,
    exporter, clientHost, armMeasurements,
    method: [options.method, `One warm-up per arm precedes the rotated measured orders (${orders.map(order => order.join(", ")).join(" / ")}).`,
      "Work medians exclude the warm-up and invalid runs. Each speedup divides the one work median by the arm's work median.",
      "wallMs measures submission through receipt collection. Member timings include admission and boot observations, span agent delivery through hello, and provider timings.",
      "Before and after each arm, the client records 1-, 5-, and 15-minute load averages for the participating hosts.",
      "Split assigns fixed shards without supervision or output relay. Span uses coherent mounts and shares one root process tree.",
      "Files are hashed on the export owner and compared against the expected manifest in each arm."],
    doesNotShow: ["Other workloads or backends.", "A physical network comparison when both providers are on the same host.",
      "Short bursts of competing host work and the cause of any performance gap across the different execution paths.",
      "The process records enumerate the span root and routed processes. Processes the origin executed directly appear only in the agent's own diagnostic, when available."],
    warmup, runs, summary };
}

export type SpanBenchmarkRecord = Awaited<ReturnType<typeof runSpanBenchmark>>;

export function writeSpanRecord(record: SpanBenchmarkRecord, directory: string) {
  return writeBenchmarkFile(record, directory);
}

export function formatSpanReport(record: SpanBenchmarkRecord) {
  const arms = record.summary.map(({ arm, medianMs, rangeMs, speedupOverOne, files, errors }) => {
    const work = medianMs === null ? "no passing runs" : `${medianMs.toFixed(2)} ms work median · ${rangeMs!.map(ms => ms.toFixed(2)).join(" to ")} ms range`;
    const ratio = speedupOverOne === null ? "" : ` · ${speedupOverOne.toFixed(2)}x over one`;
    return `${arm}  ${work}${ratio} · ${files} verified files · ${errors} errors`;
  });
  const warmupErrors = record.warmup.reduce((total, run) => total + run.errors.length, 0);
  if (warmupErrors) arms.push(`Warm-up recorded ${warmupErrors} errors`);
  return arms.join("\n");
}
