import type { EnrolledProviderPool } from "@fabric/client/provider-pool";
import type { Backend, GuestJob, ReadyProviderView } from "@fabric/contract";
import { deriveFleetComparison, fleetWork, fleetWorkItems, type FleetWorkItem } from "./derive.ts";
import { localLoadAverage } from "./local-adapter.ts";
import { readLocalMachineIdentity } from "./machine-identity.ts";
import { formatReport } from "./report.ts";
import { runBenchmark } from "./runner.ts";
import type { Benchmark, BenchmarkRecord, Fabric, FleetBackend, FleetJob, NonEmpty, Provider } from "./types.ts";

/** The guest backends a provider advertises, as a benchmark record lists them. */
export function guestBackendKinds(backends: readonly Backend[]) {
  return backends.flatMap(backend => backend.kind === "process" ? [] : [backend.kind]);
}

export async function sampleFleetHost() {
  return { identity: await readLocalMachineIdentity(), loadAverage: localLoadAverage() };
}

export type { FleetBackend, FleetComparison } from "./types.ts";
export const fleetBackends: readonly FleetBackend[] = ["wasm", "native-vm"];
const backendLabel = (backend: FleetBackend) => backend === "wasm" ? "Wasm" : "native-VM";

const memoryMiB = 256;
const script = `sum=$({ printf 'fabric fleet job %s\\n' "$1"; dd if=/dev/zero bs=1M count="$2" 2>/dev/null; } | sha256sum)
printf '%s\\n' "\${sum%% *}"`;

function workload({ index, mebibytes, sha256 }: FleetWorkItem, backend: FleetBackend): FleetJob {
  return { command: "/bin/sh", args: ["-ec", script, "fleet", String(index + 1), String(mebibytes)], backend,
    cpus: 1 + index % 2, memoryMiB, expectedSha256: sha256 };
}

export function fleetBenchmark(single: string, where: string, command: string, backend: FleetBackend = "wasm"):
  Benchmark<"one" | "all", NonEmpty<FleetJob>> {
  return {
    mode: "fleet",
    scope: `24 independent digest-checked ${backendLabel(backend)} jobs per arm ${where}, one guest and one kernel per job.`,
    method: [
      command,
      `one pins every job to ${single}; all queues the same jobs on the benchmark's enrolled providers. Makespan includes placement, admission, boot, execution and teardown.`,
      "The network field describes the selected providers. The fleet comparison checks where jobs actually completed.",
      "Job event offsets record when the client received booted and stopped, measured from the start of fleet scheduling on one clock.",
      "Jobs 1–24 alternate one and two requested vCPUs and cycle through 1, 8 and 24 MiB of zero bytes with a unique job header. Each guest requests 256 MiB RAM.",
      `/bin/sh -ec (arguments are the job number and MiB):\n${script}`,
      "Each digest is compared to a host-computed expected SHA-256. Job digests are combined in submission order and checked across every arm and round.",
    ],
    arms: ["one", "all"],
    doesNotShow: ["Jobs that share files or memory.", "Long-running jobs.", "Effects of provider loss.",
      backend === "wasm" ? "Native VM performance." : "Wasm performance."],
    async prepare() {
      const [first, ...rest] = fleetWorkItems();
      return [workload(first, backend), ...rest.map(item => workload(item, backend))];
    },
    async run(arm, [first, ...rest], measure) {
      const pin = (job: FleetJob) => ({ ...job, provider: single });
      await measure({ work: fleetWork, fleet: arm === "one" ? [pin(first), ...rest.map(pin)] : [first, ...rest] });
    },
  };
}

type FleetPool = Pick<EnrolledProviderPool, "sampleHost" | "schedule"> & {
  readonly registry: Pick<EnrolledProviderPool["registry"], "list" | "refresh">;
};

export async function runFleetBenchmark(pool: FleetPool, rounds: number, command: string, signal: AbortSignal,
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
  const where = `over pinned peer sessions with ${cohort.length} providers selected across ${distinct} host${distinct === 1 ? "" : "s"}` +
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
      const elapsed = performance.now() - start;
      return outcomes.map(({ index, provider, outcome, elapsedMs }) => {
        const { bootedMs, stoppedMs } = events[index]!;
        const target = { provider: provider?.name ?? null, ms: elapsedMs ?? elapsed,
          ...(bootedMs !== undefined && stoppedMs !== undefined && { guestEvents: { bootedMs, stoppedMs } }) };
        if (outcome.status === "queued") return { ...target, error: `Queue deadline: ${outcome.reason.map(item => `${item.name}: ${item.why}`).join(", ")}` };
        if (outcome.status === "lost" || outcome.status === "unknown") return { ...target, error: `${outcome.status}: ${outcome.reason}` };
        if (outcome.status === "refused") return { ...target, error: `Refused: ${outcome.reason.kind}` };
        const { receipt, stdout, stderr } = outcome;
        if (!provider || byName.get(provider.name) !== provider.id || receipt.kind !== "guest" || receipt.provider.id !== provider.id) {
          return { ...target, error: "Guest receipt does not match a selected provider." };
        }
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
  return { ...record, fleetComparison: deriveFleetComparison(record) };
}

export function formatFleetReport(record: BenchmarkRecord) {
  const order = record.runs.map(run => run.arm).join(", ");
  const comparison = deriveFleetComparison(record);
  const lines = [`24 digest-checked jobs · arm order ${order}`];
  if (comparison.status === "unavailable") {
    lines.push(`Fleet comparison unavailable. ${comparison.reason}`);
  } else {
    const { one, all, speedup, rounds, backend, imageSha256 } = comparison;
    lines.push(`HARDWARE RESULT · ${rounds} matched ${rounds === 1 ? "round" : "rounds"}`);
    lines.push(`  ${backendLabel(backend)} guests ran on kernel image ${imageSha256}.`);
    for (const [name, arm] of [["one", one], ["all", all]] as const) {
      const counts = arm.jobsByHost.map(({ hostId, jobs }) => `${hostId} (${jobs} jobs)`).join(", ");
      lines.push(`  ${name} median wall time ${arm.medianMs.toFixed(2)} ms on ${arm.hostCount} ${arm.hostCount === 1 ? "host" : "hosts"}. Jobs by host ID across matched rounds ${counts}`);
    }
    lines.push(`  one/all median wall time ratio ${speedup.toPrecision(4)}×`);
  }
  const diagnostics = formatReport(record).replace(`\nWhere it ran (${record.network})\n`, "\nSelected providers\n");
  lines.push("", "Recorded runs", diagnostics);
  return lines.join("\n");
}
