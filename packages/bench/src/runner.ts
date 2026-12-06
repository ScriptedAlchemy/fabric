import { armOrder, isCount, isText, isWorkDigest, kernelsFor, networkFor, phaseDigest, Proofs, summarize, validKernelImage } from "./derive.ts";
import { isToolchain, validateRecord } from "./record.ts";
import type {
  Benchmark, BenchmarkRecord, Fabric, FleetJob, Job, JobEvent, JobResult, JobRun, Measure, NonEmpty, PhaseRun, Provider, Run,
} from "./types.ts";

const message = (error: unknown): string => {
  const value = error instanceof Error ? error.message : String(error);
  return isText(value) ? value : "Job or benchmark failed without a message";
};

function finalDigest(output: string): string {
  const line = output.replace(/\r?\n$/, "").split(/\r?\n/).at(-1);
  if (!isWorkDigest(line)) throw new Error("Output must end with a sha256 line for non-empty work");
  return line;
}

function proveJob(measured: Pick<JobRun, "provider" | "backend" | "ms" | "bootMs" | "execMs">,
  result: JobResult, expected?: string): JobRun {
  const { backend, imageSha256, toolchain, exitCode, stdout, stderr } = result;
  if (!isText(backend) || !validKernelImage(backend, imageSha256) || (exitCode !== null && !Number.isInteger(exitCode)) ||
      (backend === "process" ? !isToolchain(toolchain) : toolchain !== undefined)) {
    return { ...measured, error: "Provider returned an invalid job receipt" };
  }
  const receipt = { backend, ...(imageSha256 !== undefined && { imageSha256 }), ...(toolchain !== undefined && { toolchain }), exitCode };
  if (backend !== measured.backend) return { ...measured, receipt, error: `Requested ${measured.backend}, ran ${backend}` };
  if (exitCode !== 0) {
    const diagnostic = stderr.trim().slice(-2000);
    return { ...measured, receipt, error: `Job exited with ${exitCode ?? "no exit code"}${diagnostic ? ": " + diagnostic : ""}` };
  }
  try {
    const sha256 = finalDigest(stdout);
    if (expected && sha256 !== expected) throw new Error(`Expected job digest ${expected}, received ${sha256}`);
    return { ...measured, receipt, sha256 };
  } catch (error) { return { ...measured, receipt, error: message(error) }; }
}

async function runJob(adapter: Fabric, job: Job): Promise<JobRun> {
  const marks: Partial<Record<JobEvent, number>> = {};
  const start = performance.now();
  const timing = () => {
    const { boot, booted, exec, stop } = marks;
    return {
      ms: performance.now() - start,
      ...(boot !== undefined && booted !== undefined && boot <= booted && { bootMs: booted - boot }),
      ...(exec !== undefined && stop !== undefined && exec <= stop && { execMs: stop - exec }),
    };
  };
  const target = { provider: job.provider, backend: job.backend };
  try {
    const result = await adapter.runJob(job, event => { marks[event] ??= performance.now(); });
    return proveJob({ ...target, ...timing() }, result);
  } catch (error) {
    return { ...target, ...timing(), error: message(error) };
  }
}

async function runFleet(adapter: Fabric, jobs: NonEmpty<FleetJob>, providers: NonEmpty<Provider>): Promise<JobRun[]> {
  if (!adapter.runFleet) throw new Error("This adapter cannot schedule a fleet queue");
  const hasProvider = (provider: string | null | undefined, backend: string) =>
    providers.some(entry => (provider === undefined || entry.name === provider) && entry.backends.includes(backend));
  for (const job of jobs) {
    if (!hasProvider(job.provider, job.backend) || !isWorkDigest(job.expectedSha256)) throw new Error("Fleet job has an invalid target or expected digest");
  }
  const results = await adapter.runFleet(jobs);
  if (results.length !== jobs.length) throw new Error("Fleet adapter returned an incomplete queue");
  return jobs.map((job, index) => {
    const outcome = results[index]!;
    const { result, error, provider, ...timing } = outcome;
    const measured = { provider, backend: job.backend, ...timing };
    if (provider !== null && !hasProvider(provider, job.backend)) {
      return { ...measured, provider: null, error: `Unexpected fleet provider ${provider}` };
    }
    if (error !== undefined) return { ...measured, error };
    if (provider === null || (job.provider !== undefined && provider !== job.provider)) {
      return { ...measured, error: `Expected provider ${job.provider ?? "from the fleet"}, received ${provider}` };
    }
    return proveJob(measured, result, job.expectedSha256);
  });
}

async function runArm<Arm extends string, Prepared>(
  benchmark: Benchmark<Arm, Prepared>, adapter: Fabric, providers: NonEmpty<Provider>,
  prepared: Prepared, proofs: Proofs, round: number, arm: Arm,
): Promise<Run> {
  const position = { round, arm };
  const phases: PhaseRun[] = [];
  const label = `round ${round}, arm ${arm}`;
  const workNames = new Set<string>();
  let pending: Promise<unknown> | undefined;
  let phaseFailure: string | undefined;
  let closed = false;
  const measure: Measure = phase => {
    const timed = async () => {
      if (!isText(phase.work) || workNames.has(phase.work)) throw new Error(`Invalid or repeated work name: ${phase.work}`);
      workNames.add(phase.work);
      const from = performance.now();
      const outcomes = await (phase.fleet ? runFleet(adapter, phase.fleet, providers) : runJobs(phase.job));
      const ms = performance.now() - from;
      const sha256 = phaseDigest(outcomes);
      const result = { work: phase.work, ms, jobs: outcomes, ...(sha256 && { sha256 }) };
      const error = proofs.check(result, `${label}, work ${phase.work}`);
      phases.push({ ...result, ...(error && { error }) });
      if (error) throw new Error(error);
      if (!sha256) throw new Error("Phase produced no digest");
      return { ms, sha256 };
    };
    function runJobs(input: Job | NonEmpty<Job>) {
      const jobs = "provider" in input ? [input] : input;
      if (!jobs.length) throw new Error("A timed phase needs at least one job");
      for (const job of jobs) {
        if (!providers.some(provider => provider.name === job.provider && provider.backends.includes(job.backend))) {
          throw new Error(`Provider ${job.provider} does not offer ${job.backend}`);
        }
      }
      return Promise.all(jobs.map(job => runJob(adapter, job)));
    }
    const task = (closed || pending
      ? Promise.reject(new Error("Await each measure call before starting another phase"))
      : timed()).catch(error => {
      phaseFailure ??= message(error);
      throw error;
    }).finally(() => {
      if (pending === task) pending = undefined;
    });
    pending ??= task;
    void task.catch(() => {});
    return task;
  };
  try {
    const reason = benchmark.unavailable?.(arm, prepared);
    if (reason !== undefined) {
      if (!isText(reason)) throw new Error("A skipped arm needs a reason");
      return { ...position, status: "skipped", reason };
    }
    await benchmark.run(arm, prepared, measure);
    if (pending) {
      await pending;
      throw new Error("Benchmark returned while a timed phase was still running");
    }
    if (phaseFailure) throw new Error(phaseFailure);
    if (!phases.length) throw new Error("Arm did not measure any work");
    return { ...position, status: "passed", phases };
  } catch (error) {
    await pending?.catch(() => {});
    return { ...position, status: "failed", phases, reason: message(error) };
  } finally {
    closed = true;
  }
}

export async function runBenchmark<Arm extends string, Prepared>(
  benchmark: Benchmark<Arm, Prepared>, adapter: Fabric, rounds: number,
): Promise<BenchmarkRecord> {
  if (!isCount(rounds)) throw new RangeError("Rounds must be a positive integer");
  if (!benchmark.arms.length || benchmark.arms.some(arm => !isText(arm)) || new Set(benchmark.arms).size !== benchmark.arms.length) {
    throw new TypeError("A benchmark needs distinct, named arms");
  }
  if (!benchmark.doesNotShow.length || benchmark.doesNotShow.some(item => !isText(item))) {
    throw new TypeError("doesNotShow must describe at least one limitation");
  }
  const startedAt = new Date().toISOString();
  const providers = await adapter.listProviders();
  const prepared = await benchmark.prepare(adapter, providers);
  const proofs = new Proofs();
  const runs: Run[] = [];
  for (let round = 1; round <= rounds; round++) {
    for (const arm of armOrder(benchmark.arms, round)) {
      runs.push(await runArm(benchmark, adapter, providers, prepared, proofs, round, arm));
    }
  }
  const record: BenchmarkRecord = {
    schema: 2,
    mode: benchmark.mode,
    startedAt,
    scope: benchmark.scope,
    method: [...benchmark.method, `Arm order: ${runs.map(run => run.arm).join(", ")}`],
    doesNotShow: benchmark.doesNotShow,
    network: networkFor(providers),
    providers,
    kernels: kernelsFor(runs),
    rounds,
    arms: benchmark.arms,
    runs,
    summary: summarize(benchmark.arms, runs),
  };
  const problems = validateRecord(record);
  if (problems.length) throw new Error(problems.join("\n"));
  return record;
}
