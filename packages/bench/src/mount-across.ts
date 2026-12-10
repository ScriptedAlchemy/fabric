import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { EnrolledProviderPool } from "@fabric/client/provider-pool";
import { parseExportName } from "@fabric/contract";
import type { GuestJob, ReadyProviderView } from "@fabric/contract";
import { hash } from "./derive.ts";
import { guestBackendKinds } from "./fleet.ts";
import { formatReport } from "./report.ts";
import { runBenchmark } from "./runner.ts";
import type { Benchmark, BenchmarkRecord, Fabric, NonEmpty, Provider } from "./types.ts";

const mebibytes = 1;
const fileBytes = mebibytes * 1024 * 1024;
const payload = "payload";
const expected = hash(Buffer.alloc(fileBytes));
const script = `dd if=/dev/zero of=/work/${payload} bs=1024 count=1024 2>/dev/null
sum=$(sha256sum /work/${payload})
printf '%s\\n' "\${sum%% *}"`;

export function acrossMountBenchmark(here: string, elsewhere: string, where: string, command: string): Benchmark<"guest-here" | "guest-elsewhere", { here: string; elsewhere: string }> {
  return {
    mode: "mount",
    scope: `Write then read a ${mebibytes} MiB file through one mounted export, with the guest digest and the exporting host digest compared, ${where}.`,
    method: [
      command,
      `guest-here runs the guest on ${here}, which also serves the export. guest-elsewhere serves the export on ${here} and runs the guest on ${elsewhere}.`,
      "Each job receives its own mount grant for that provider. Wall time includes grant issuance, guest boot, the write, the read, and the host digest check.",
      `/bin/sh -ec:\n${script}`,
      `The guest prints the SHA-256 of /work/${payload}. The exporting host hashes the same new file and requires the same digest, ${expected}.`,
    ],
    arms: ["guest-here", "guest-elsewhere"],
    doesNotShow: [
      "Concurrent writers.",
      "File lock behaviour. Locks stay local to each guest.",
      "Many small files.",
      "A 256 MiB transfer. This run copies 1 MiB of zeros.",
    ],
    async prepare() { return { here, elsewhere }; },
    async run(arm, providers, measure) {
      await measure({
        work: `write-then-read-${mebibytes}-mib`,
        job: { provider: arm === "guest-here" ? providers.here : providers.elsewhere, backend: "wasm", command: "/bin/sh", args: ["-ec", script], memoryMiB: 128 },
      });
    },
  };
}

export async function runAcrossMountBenchmark(pool: EnrolledProviderPool, directory: string, exporterId: string, rounds: number, command: string, signal: AbortSignal) {
  await pool.registry.refresh();
  const ready = pool.registry.list().flatMap(view => view.state === "ready" ? [view] : []);
  const exporter = ready.find(view => view.capabilities.id === exporterId);
  const other = ready.find(view => view.capabilities.id !== exporterId && view.capabilities.backends.some(backend => backend.kind === "wasm"));
  if (!exporter || !other) throw new Error("The across mount benchmark needs the exporting provider and another enrolled Wasm provider.");
  const byName = new Map([[exporter.capabilities.name, exporter.capabilities.id], [other.capabilities.name, other.capabilities.id]]);
  if (byName.size !== 2) throw new Error("The across mount benchmark needs unique provider names.");
  const sample = async (view: ReadyProviderView): Promise<Provider> => {
    const { identity, loadAverage } = await pool.sampleHost(view.capabilities.id);
    return { name: view.capabilities.name, identity, load: { loadAverage }, backends: guestBackendKinds(view.capabilities.backends) };
  };
  const cohort = await Promise.all([sample(exporter), sample(other)] as const);
  const providers: NonEmpty<Provider> = [cohort[0], cohort[1]];
  const distinct = new Set(providers.map(provider => provider.identity.id)).size;
  const where = distinct === providers.length
    ? `on ${distinct} distinct hosts using enrolled mount sessions`
    : `between two providers on ${distinct} host using enrolled mount sessions`;
  const adapter: Fabric = {
    async listProviders() { return providers; },
    async runJob(job) {
      signal.throwIfAborted();
      const id = byName.get(job.provider);
      if (!id) throw new Error(`Unknown mount provider ${job.provider}`);
      const exportName = parseExportName("mount-bench");
      if (!exportName.ok) throw new Error(exportName.error.message);
      const request: GuestJob = {
        isolation: "guest", command: job.command, args: job.args ?? [], backend: "wasm", memoryMiB: job.memoryMiB ?? 128,
        where: { kind: "provider", id }, mounts: [{ export: exportName.value, at: "/work", mode: "rw" }], timeoutMs: 120_000,
      };
      const output = join(directory, payload);
      try {
        const [outcome] = await pool.schedule([request], { deadlineMs: 120_000, signal });
        if (!outcome) throw new Error("The scheduler returned no mount job");
        const result = outcome.outcome;
        if (result.status === "queued") throw new Error(`Queue deadline: ${result.reason.map(item => item.why).join(", ")}`);
        if (result.status === "lost" || result.status === "unknown") throw new Error(`${result.status}: ${result.reason}`);
        if (result.status === "refused") {
          const why = result.reason.kind === "mount-denied" ? result.reason.why : result.reason.kind;
          throw new Error(`Refused: ${why}`);
        }
        if (result.status !== "done" || result.receipt.backend.kind !== "wasm") throw new Error("The mount job did not finish on the Wasm guest");
        if (outcome.provider?.id !== id || result.receipt.provider.id !== id) {
          throw new Error(`The mount job did not run on the requested provider ${job.provider}`);
        }
        if (result.truncated.stdout) throw new Error("The mount job stdout was truncated");
        const mountTransfers = result.receipt.transfers.filter(transfer => transfer.kind === "mount" && transfer.at === "/work");
        if (mountTransfers.length !== (id === exporterId ? 0 : 1)) {
          throw new Error("Unexpected transfer count for /work");
        }
        const hostDigest = hash(await readFile(output));
        const guestDigest = result.stdout.trim().split(/\r?\n/).at(-1);
        if (hostDigest !== expected || guestDigest !== expected) {
          throw new Error(`Host digest ${hostDigest} and guest digest ${guestDigest ?? "missing"} must both be ${expected}`);
        }
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, backend: "wasm", imageSha256: result.receipt.backend.wasmKernel };
      } finally {
        await rm(output, { force: true });
      }
    },
  };
  const record = await runBenchmark(acrossMountBenchmark(exporter.capabilities.name, other.capabilities.name, where, command), adapter, rounds);
  signal.throwIfAborted();
  return record;
}

export function formatAcrossMountReport(record: BenchmarkRecord) {
  const hardware = record.network === "hardware" ? "\nHARDWARE RESULT — distinct host identities" : "";
  return `Mounted write then read · ${record.network}\n${formatReport(record)}${hardware}`;
}
