import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { hash } from "./derive.ts";
import { fingerprintDirectory } from "./fingerprint.ts";
import type { SpanWork } from "./span.ts";
import { realDecoders, realExpected, realJobs, realProbeSamples, realScripts } from "./span-mix-real.ts";

const execute = promisify(execFile);
export const spanMount = "/span-bench";
const input = `${spanMount}/mix-input`;
const units = 64;
const workers = 6;
const threadMiB = 64;
const pipelineMiB = 16;
const largeMiB = 48;
const processCount = 2048;
const packageFiles = 2048;
const probeSamples = 100;
const retainedProbeSamples = 256;
const block = Buffer.alloc(1 << 20);

export const mixJobs = [
  { id: "threads", represents: "One unsplittable renderer or parallel codec", cpus: workers },
  { id: "build", represents: "A parallel compile and execute from a shared build tree", cpus: 8 },
  { id: "pipelines", represents: "Long compression pipelines whose stages share pipes", cpus: 4 },
  { id: "processes", represents: "Shell build or test tooling launching tiny commands", cpus: 1 },
  { id: "package", represents: "A package install unpacking and checking many small files", cpus: 1 },
  { id: "large", represents: "An artifact writer and reader on shared storage", cpus: 1 },
  { id: "probe", represents: "The wake latency of an interactive event loop", cpus: 1 },
] as const;
export type MixJob = typeof mixJobs[number]["id"] | typeof realJobs[number]["id"];
export interface MixJobDefinition {
  id: MixJob;
  represents: string;
  cpus: number;
  memoryMiB?: number;
}
export type MixTier = "base" | "real";
const jobIds = [...new Set<MixJob>([...mixJobs, ...realJobs].map(job => job.id))];
const tag = "FABRIC_SPAN_MIX_JOB=";

export function mixProcessLabel(env: readonly string[]) {
  const value = env.find(entry => entry.startsWith(tag))?.slice(tag.length);
  return jobIds.find(id => id === value);
}

export interface SpanMix extends SpanWork {
  tier: MixTier;
  remoteJobs?: readonly MixJob[];
  jobs: readonly MixJobDefinition[];
  inputHashes: { helper: string; scripts: string; tree: string; package?: string };
}

function zeroHash(mib: number, prefix = "") {
  const digest = createHash("sha256").update(prefix);
  for (let i = 0; i < mib; i++) digest.update(block);
  return digest.digest("hex");
}

function launcher() {
  return `failed=0
pids=
probe=
export FABRIC_SPAN_PROBE_STOP="$FABRIC_SPAN_RUN/probe-stop"
for job do
  case "$job" in
    remote:*) job=\${job#remote:}; export FABRIC_SPAN=remote ;;
    build|project-build|c-build) export FABRIC_SPAN=local ;;
    *) unset FABRIC_SPAN ;;
  esac
  export FABRIC_SPAN_MIX_JOB="$job"
  "${input}/$job" &
  case "$job" in
    probe) probe=$! ;;
    *) pids="$pids $!" ;;
  esac
done
for pid in $pids; do wait "$pid" || failed=1; done
if [ -n "$probe" ]; then
  if ! : > "$FABRIC_SPAN_PROBE_STOP"; then
    kill "$probe" 2>/dev/null
    failed=1
  fi
  wait "$probe" || failed=1
fi
exit "$failed"`;
}

export function mixJobCommand(id: MixJob): SpanWork["command"] {
  return [`${input}/${id}`];
}

export function mixCommand(definitions: readonly MixJobDefinition[], remoteJobs: readonly MixJob[] = []): SpanWork["command"] {
  const args = definitions.map(({ id }) => remoteJobs.includes(id) ? "remote:" + id : id);
  return ["/bin/sh", "-c", launcher(), "fabric-mix", ...args];
}

function jobScript(job: MixJob, body: string, setup = "") {
  return `#!/bin/sh
unset FABRIC_SPAN
export FABRIC_SPAN_MIX_JOB=${job}
out="$FABRIC_SPAN_OUTPUT/${job}"
scratch="$FABRIC_SPAN_RUN/${job}"
mkdir -p "$out" "$scratch" || exit 1
read -r setup_start _ </proc/uptime || exit 1
: > "$scratch/setup" || exit 1
(
  set -e
${setup}
  read -r start _ </proc/uptime
  printf '%s %s\\n' "$setup_start" "$start" > "$scratch/start"
${body}
) >"$scratch/stdout" 2>"$scratch/stderr"
status=$?
read -r end _ </proc/uptime || exit 1
printf '%s %s\\n' "$end" "$status" > "$scratch/result" || exit 1
exit "$status"
`;
}

function probeBody(samples: number) {
  return `"${input}/mix-work" probe ${samples} "$scratch/samples" "\${FABRIC_SPAN_PROBE_STOP:-}" > "$out/deadlines.txt"`;
}

/** Writes each job's script into DIRECTORY and returns the hash of the scripts in order. */
async function writeJobScripts(directory: string, scripts: readonly (readonly [MixJob, string])[]) {
  for (const [id, script] of scripts) await writeFile(join(directory, id), script, { mode: 0o755 });
  return hash(JSON.stringify(scripts));
}

function probeHash(samples: number) {
  return hash(Array.from({ length: samples }, (_, i) => `${(i + 1) * 50}\n`).join(""));
}

export async function prepareSpanMix(root: string, tier: MixTier, helper: Buffer): Promise<SpanMix> {
  const directory = join(root, "mix-input");
  await mkdir(directory);
  await writeFile(join(directory, "mix-work"), helper, { mode: 0o755 });
  const inputHashes = { helper: hash(helper) };
  if (tier === "real") {
    const scripts = await writeJobScripts(directory, realJobs.map(({ id }) => {
      const { body, setup } = realScripts[id];
      return [id, jobScript(id, id === "probe" ? probeBody(realProbeSamples) : body, setup)] as const;
    }));
    const expected = new Map(realExpected).set("probe/deadlines.txt", probeHash(realProbeSamples));
    return { tier, jobs: realJobs, inputHashes: { ...inputHashes, scripts, tree: await fingerprintDirectory(directory) },
      command: mixCommand(realJobs), expected, decode: realDecoders, output: "out" };
  }
  const staging = join(directory, "package-tree");
  await mkdir(join(directory, "source"), { recursive: true });
  await mkdir(staging);
  const expected = new Map<string, string>();
  let checksums = "";
  try {
    const names: string[] = [];
    for (let i = 0; i < packageFiles; i++) {
      const name = `pkg-${i}.txt`;
      names.push(name);
      const bytes = `fabric package file ${i} ${hash(String(i))}\n`;
      const digest = hash(bytes);
      expected.set(`package/${name}`, digest);
      checksums += `${digest}  ${name}\n`;
      await writeFile(join(staging, name), bytes);
      // Ustar records mtime. A fixture rebuilt in another session must keep the same bytes.
      await utimes(join(staging, name), 0, 0);
    }
    await execute("tar", ["--format", "ustar", "-cf", join(directory, "package.tar"), "-C", staging, ...names.sort()]);
  } finally {
    await rm(staging, { recursive: true });
  }
  await writeFile(join(directory, "checksums"), checksums);
  for (let i = 1; i <= units; i++) {
    await writeFile(join(directory, "source", `unit-${i}`), `${i}\n`);
    expected.set(`build/${i}.txt`, hash(`${i * i + 17}\n`));
  }
  const large = zeroHash(largeMiB);
  const pipeline = zeroHash(pipelineMiB);
  for (let i = 1; i <= 4; i++) expected.set(`pipelines/${i}.sha256`, hash(`${pipeline}  -\n`));
  expected.set("large/artifact", large);
  expected.set("large/read.sha256", hash(`${large}  -\n`));
  expected.set("processes/status.txt", hash(Array.from({ length: processCount }, (_, i) => `${i + 1}\n`).join("")));
  expected.set("probe/deadlines.txt", probeHash(probeSamples));
  expected.set("threads/result", hash(Array.from({ length: workers }, (_, i) => zeroHash(threadMiB, `${i}\n`)).join("\n") + "\n"));

  const bodies: Record<typeof mixJobs[number]["id"], string> = {
    threads: `"${input}/mix-work" threads ${workers} ${threadMiB} > "$out/result"`,
    build: `compile() {
  awk '{ print "#!/bin/sh"; print "echo " ($1 * $1 + 17) }' "${input}/source/unit-$1" > "$scratch/unit-$1"
  chmod +x "$scratch/unit-$1"
  "$scratch/unit-$1" > "$out/$1.txt"
}
i=1
while [ "$i" -le ${units} ]; do
  pids=
  limit=$((i + 8))
  while [ "$i" -le ${units} ] && [ "$i" -lt "$limit" ]; do
    compile "$i" &
    pids="$pids $!"
    i=$((i + 1))
  done
  failed=0
  for pid in $pids; do wait "$pid" || failed=1; done
  [ "$failed" -eq 0 ] || exit "$failed"
done`,
    pipelines: `stream() {
  head -c ${pipelineMiB * 2 ** 20} /dev/zero | gzip -c | gzip -dc | sha256sum > "$out/$1.sha256"
}
pids=
for i in 1 2 3 4; do stream "$i" & pids="$pids $!"; done
failed=0
for pid in $pids; do wait "$pid" || failed=1; done
exit "$failed"`,
    processes: `i=0
while [ "$i" -lt ${processCount} ]; do
  /bin/busybox expr "$i" + 1
  i=$((i + 1))
done > "$out/status.txt"`,
    package: `tar -xf "${input}/package.tar" -C "$out"
cd "$out"
sha256sum -c "${input}/checksums" >/dev/null`,
    large: `dd if=/dev/zero of="$out/artifact" bs=524288 count=${largeMiB * 2}
sha256sum < "$out/artifact" > "$out/read.sha256"`,
    probe: probeBody(probeSamples),
  };
  const scripts = await writeJobScripts(directory, mixJobs.map(({ id }) => [id, jobScript(id, bodies[id])] as const));

  return { command: mixCommand(mixJobs), expected, output: "out", tier, jobs: mixJobs,
    inputHashes: { ...inputHashes, scripts, tree: await fingerprintDirectory(directory),
      package: hash(await readFile(join(directory, "package.tar"))) } };
}

function percentile(samples: readonly number[], p: number) {
  return samples[Math.ceil(samples.length * p) - 1]!;
}

export async function readMixObservation(run: string, id: MixJob, tier: MixTier, followWorkload: boolean) {
  const directory = join(run, id);
  const absent = <T>(fallback: T) => (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return fallback;
    throw error;
  };
  const read = (file: string) => readFile(join(directory, file), "utf8").catch(absent(""));
  const [start, result, stderr, stdout, raw] = await Promise.all([
    read("start"), read("result"), read("stderr"), read("stdout"), id === "probe" ? read("samples") : "",
  ]);
  const timestamp = (file: string) => stat(join(directory, file)).then(info => info.mtimeMs, absent(null));
  const [setupAt, workAt, endAt] = await Promise.all(["setup", "start", "result"].map(timestamp));
  const began = /^(\d+(?:\.\d+)?) (\d+(?:\.\d+)?)\n$/.exec(start);
  const ended = /^(\d+(?:\.\d+)?) (\d+)\n$/.exec(result);
  const elapsed = began && ended ? Math.round((Number(ended[1]) - Number(began[2])) * 1000) : -1;
  const setupMs = began ? Math.round((Number(began[2]) - Number(began[1])) * 1000) : null;
  const status = ended ? Number(ended[2]) : null;
  const error = status !== null && status !== 0 ? `Job exited ${status}${began ? "" : " during setup"}`
    : status === null || elapsed < 0 ? "Missing or invalid job timing and exit status" : undefined;
  const [header, ...lines] = raw.trimEnd().split("\n");
  const count = Number(/^count (\d+)$/.exec(header ?? "")?.[1]);
  let previous = 0;
  const samples = lines.map(line => {
    const [deadline, late, extra] = line.split(" ");
    const index = Number(deadline) / 50;
    if (!Number.isSafeInteger(index) || index <= previous || index > count || late === undefined || !/^\d+$/.test(late) || extra !== undefined) {
      return { deadlineMs: NaN, lateMs: NaN };
    }
    previous = index;
    return { deadlineMs: Number(deadline), lateMs: Number(late) / 1e6 };
  });
  const minimum = tier === "real" ? realProbeSamples : probeSamples;
  const probeValid = Number.isSafeInteger(count * 50) && (followWorkload ? count >= minimum : count === minimum)
    && samples.length === Math.min(count, retainedProbeSamples) && samples.every((sample, index) =>
      Number.isFinite(sample.lateMs) && (count > retainedProbeSamples || sample.deadlineMs === (index + 1) * 50));
  const sorted = probeValid ? samples.map(sample => sample.lateMs).sort((a, b) => a - b) : [];
  return { durationMs: elapsed >= 0 ? elapsed : null, setupMs, status, stderr: stderr.trimEnd(),
    exporterTimeline: { setupAt: setupAt ?? null, workAt: workAt ?? null, endAt: endAt ?? null },
    ...(status !== 0 && stdout && { stdout: stdout.trimEnd() }),
    error: error ?? (id === "probe" && !probeValid ? "Missing or invalid probe samples" : undefined),
    ...(id === "probe" && { probe: probeValid
      ? { mode: followWorkload ? "until-workload-exit" as const : "fixed-window" as const, deadlineWindowMs: count * 50,
        observedDeadlines: count, sampleCount: samples.length, lateMs: samples.map(sample => sample.lateMs),
        retainedDeadlines: samples.map(sample => sample.deadlineMs).join(" "),
        p50Ms: percentile(sorted, .5), p95Ms: percentile(sorted, .95), p99Ms: percentile(sorted, .99) } : null }) };
}

type MixObservation = Awaited<ReturnType<typeof readMixObservation>>;

/** Times come from file mtimes on the export owner, not different guests' clocks. */
export function mixProbeOverlap(jobs: readonly (MixObservation & { id: MixJob })[]) {
  const probe = jobs.find(job => job.id === "probe");
  const interval = probe?.probe && probe.exporterTimeline.workAt !== null && probe.exporterTimeline.endAt !== null
    ? [probe.exporterTimeline.workAt, probe.exporterTimeline.endAt] as const : null;
  return jobs.filter(job => job.id !== "probe").map(({ id, exporterTimeline: { setupAt, workAt, endAt } }) => {
    const overlap = (first: number | null, last: number | null) =>
      !interval || first === null || last === null || first > last || interval[0] > interval[1] ? null
        : Math.max(0, Math.min(last, interval[1]) - Math.max(first, interval[0]));
    return { id, setupMs: overlap(setupAt, workAt), workMs: overlap(workAt, endAt) };
  });
}

export const mixStartMethod = "The mix launches every job at once, without a deliberate delay.";
