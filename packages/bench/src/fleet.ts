import { createHash } from "node:crypto";
import type { EnrolledProviderPool } from "@fabric/client/provider-pool";
import type { Backend, GuestJob, ReadyProviderView } from "@fabric/contract";
import { localLoadAverage } from "./local-adapter.ts";
import { readLocalMachineIdentity } from "./machine-identity.ts";
import { formatReport } from "./report.ts";
import { runBenchmark } from "./runner.ts";
import type { Benchmark, BenchmarkRecord, Fabric, FleetJob, NonEmpty, Provider } from "./types.ts";

/** The guest backends a provider advertises, as a benchmark record lists them. */
export function guestBackendKinds(backends: readonly Backend[]) {
  return backends.flatMap(backend => backend.kind === "process" ? [] : [backend.kind]);
}

export async function sampleFleetHost() {
  return { identity: await readLocalMachineIdentity(), loadAverage: localLoadAverage() };
}

/** The guest backend every job in a fleet benchmark requests. */
export type FleetBackend = "wasm" | "native-vm";
export const fleetBackends: readonly FleetBackend[] = ["wasm", "native-vm"];
const backendLabel = (backend: FleetBackend) => backend === "wasm" ? "Wasm" : "native-VM";

const work = "24 independent jobs";
const memoryMiB = 256;
const script = `sum=$({ printf 'fabric fleet job %s\\n' "$1"; dd if=/dev/zero bs=1M count="$2" 2>/dev/null; } | sha256sum)
printf '%s\\n' "\${sum%% *}"`;

function workload(index: number, backend: FleetBackend): FleetJob {
  const mebibytes = [1, 8, 24][index % 3]!;
  const number = String(index + 1);
  const hash = createHash("sha256").update(`fabric fleet job ${number}\n`);
  const zeros = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < mebibytes; i++) hash.update(zeros);
  return { command: "/bin/sh", args: ["-ec", script, "fleet", number, String(mebibytes)], backend,
    cpus: 1 + index % 2, memoryMiB, expectedSha256: hash.digest("hex") };
}

const jobs = (backend: FleetBackend): NonEmpty<FleetJob> =>
  [workload(0, backend), ...Array.from({ length: 23 }, (_, i) => workload(i + 1, backend))];

export function fleetBenchmark(single: string, where: string, command: string, backend: FleetBackend = "wasm"):
  Benchmark<"one" | "all", NonEmpty<FleetJob>> {
  return {
    mode: "fleet",
    scope: `24 independent digest-checked ${backendLabel(backend)} jobs per arm ${where}, one guest and one kernel per job.`,
    method: [
      command,
      `one pins every job to ${single}; all queues the same jobs on the benchmark's enrolled providers. Makespan includes placement, admission, boot, execution and teardown.`,
      "Job event offsets record when the client received booted and stopped, measured from the start of fleet scheduling on one clock.",
      "Jobs 1–24 alternate one and two requested vCPUs and cycle through 1, 8 and 24 MiB of zero bytes with a unique job header. Each guest requests 256 MiB RAM.",
      `/bin/sh -ec (arguments are the job number and MiB):\n${script}`,
      "Each digest is compared to a host-computed expected SHA-256. Job digests are combined in submission order and checked across every arm and round.",
    ],
    arms: ["one", "all"],
    doesNotShow: ["Jobs that share files or memory.", "Long-running jobs.", "Effects of provider loss.",
      backend === "wasm" ? "Native VM performance." : "Wasm performance."],
    async prepare() { return jobs(backend); },
    async run(arm, [first, ...rest], measure) {
      const pin = (job: FleetJob) => ({ ...job, provider: single });
      await measure({ work, fleet: arm === "one" ? [pin(first), ...rest.map(pin)] : [first, ...rest] });
    },
  };
}

export async function runFleetBenchmark(pool: EnrolledProviderPool, rounds: number, command: string, signal: AbortSignal,
  backend: FleetBackend = "wasm") {
  await pool.registry.refresh();
  const members = pool.registry.list();
  // A member that is not answering sits the run out; the record names it.
  const excluded = members.flatMap(view => view.state === "ready" ? [] : [view.name]);
  const views: ReadyProviderView[] = members.flatMap(view => view.state === "ready" ? [view] : []).map(view => {
    if (!view.capabilities.backends.some(offered => offered.kind === backend) || view.capabilities.limits.maxGuestMemoryMiB < memoryMiB) {
      throw new Error(`${view.capabilities.name} needs a ${backendLabel(backend)} backend and ${memoryMiB} MiB per guest.`);
    }
    return view;
  });
  views.sort((a, b) => b.capabilities.limits.cores - a.capabilities.limits.cores || a.capabilities.name.localeCompare(b.capabilities.name));
  const [first, ...rest] = views;
  if (!first || !rest.length) throw new Error(`Fleet benchmark needs at least two ready providers.${excluded.length ? ` Not answering: ${excluded.join(", ")}.` : ""}`);
  if (first.capabilities.limits.cores < 2) throw new Error("Fleet benchmark needs a provider that can run two-vCPU guests in the one arm.");
  const byName = new Map(views.map(view => [view.capabilities.name, view.capabilities.id]));
  if (byName.size !== views.length) throw new Error("Fleet benchmark needs unique enrolled provider names.");
  const providers = new Set(byName.values());
  const sample = async ({ capabilities: { id, name, backends } }: ReadyProviderView): Promise<Provider> => {
    const { identity, loadAverage } = await pool.sampleHost(id);
    return { name, identity, load: { loadAverage }, backends: guestBackendKinds(backends) };
  };
  const [head, ...tail] = await Promise.all([sample(first), ...rest.map(sample)] as const);
  const cohort: NonEmpty<Provider> = [head, ...tail];
  const distinct = new Set(cohort.map(provider => provider.identity.id)).size;
  const where = (distinct === cohort.length ? `on ${distinct} distinct hosts over pinned peer sessions`
    : `over pinned peer sessions across ${cohort.length} providers on ${distinct} host${distinct === 1 ? "" : "s"}`) +
    (excluded.length ? `; ${excluded.join(", ")} did not answer and sat out` : "");
  const adapter: Fabric = {
    async listProviders() { return cohort; },
    async runJob() { throw new Error("Use a fleet phase to measure the entire queue."); },
    async runFleet(jobs) {
      signal.throwIfAborted();
      const requests: GuestJob[] = jobs.map(({ provider, command, args, cpus, memoryMiB }) => {
        const pinned = provider === undefined ? undefined : byName.get(provider);
        if (provider !== undefined && !pinned) throw new Error(`Unknown fleet provider ${provider}`);
        return { isolation: "guest", command, where: pinned ? { kind: "provider", id: pinned } : { kind: "any" }, backend,
          ...(args !== undefined && { args }), ...(cpus !== undefined && { cpus }), ...(memoryMiB !== undefined && { memoryMiB }), timeoutMs: 120_000 };
      });
      const events: { bootedMs?: number; stoppedMs?: number }[] = jobs.map(() => ({}));
      const start = performance.now();
      const outcomes = await pool.schedule(requests, { providers, deadlineMs: 300_000, signal, onEvent(index, event) {
        const timing = events[index]!;
        if (event.type === "booted") timing.bootedMs = performance.now() - start;
        if (event.type === "stopped") timing.stoppedMs = performance.now() - start;
      } });
      if (jobs.every(job => !job.provider) && outcomes.every(job => job.outcome.status === "done" && job.outcome.exitCode === 0) &&
          new Set(outcomes.map(job => job.provider?.id)).size !== providers.size) {
        throw new Error("The all arm did not use every enrolled provider.");
      }
      const elapsed = performance.now() - start;
      return outcomes.map(({ index, provider, outcome, elapsedMs }) => {
        const { bootedMs, stoppedMs } = events[index]!;
        const target = { provider: provider?.name ?? null, ms: elapsedMs ?? elapsed,
          ...(bootedMs !== undefined && stoppedMs !== undefined && { guestEvents: { bootedMs, stoppedMs } }) };
        if (outcome.status === "queued") return { ...target, error: `Queue deadline: ${outcome.reason.map(item => `${item.name}: ${item.why}`).join(", ")}` };
        if (outcome.status === "lost" || outcome.status === "unknown") return { ...target, error: `${outcome.status}: ${outcome.reason}` };
        if (outcome.status === "refused") return { ...target, error: `Refused: ${outcome.reason.kind}` };
        const { receipt, stdout, stderr } = outcome;
        const image = receipt.backend.kind === "wasm" ? receipt.backend.wasmKernel
          : receipt.backend.kind === "native-vm" ? receipt.backend.nativeLinuxImage : undefined;
        if (receipt.backend.kind !== backend || image === undefined || outcome.truncated.stdout) {
          return { ...target, error: `Expected an untruncated ${backendLabel(backend)} job receipt, got ${receipt.backend.kind}` };
        }
        const { bootMs, execMs } = receipt.timings;
        return { ...target, bootMs, execMs, result: { stdout, stderr, backend, imageSha256: image,
          exitCode: outcome.status === "done" ? outcome.exitCode : null } };
      });
    },
  };
  const record = await runBenchmark(fleetBenchmark(first.capabilities.name, where, command, backend), adapter, rounds);
  signal.throwIfAborted();
  return record;
}

export function formatFleetReport(record: BenchmarkRecord) {
  const order = record.runs.map(run => run.arm).join(", ");
  const digests = record.runs.every(run => run.status === "passed") ? "\nAll job digests matched in every arm and round." : "";
  const hardware = record.network === "hardware" ? "\nHARDWARE RESULT — distinct host identities" : "";
  return `24 digest-checked jobs · arm order ${order}\n${formatReport(record)}${digests}${hardware}`;
}
