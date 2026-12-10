import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { SpanBenchAttempt } from "@fabric/bench/span";
import { fabricHome } from "@fabric/provider/provider-identity";
import { resultsDir } from "./build-dir.ts";
import { describe, prepareFleetGuest } from "./fleet.ts";
import { startLoopbackFleet } from "./loopback-fleet.ts";
import { parseMountArgument } from "./mount-argument.ts";
import { guestOptions, parseGuestArguments, resolveGuestRequest } from "./run.ts";
import { publishExport } from "./share.ts";
import { prepareSpanMembers, runFleetSpan, selectSpanProviders, spanBackend } from "./span.ts";
import { UsageError } from "./usage.ts";

export async function spanBenchCommand(args: string[], signal: AbortSignal) {
  const { formatSpanReport, parseSpanManifest, prepareSpanHashes, runSpanBenchmark, spanMount, spanOutputPath, writeSpanRecord } =
    await import(/* webpackIgnore: true */ "@fabric/bench/span");
  const delimiter = args.indexOf("--");
  const command = delimiter < 0 ? [] : args.slice(delimiter + 1);
  const { values } = parseArgs({
    args: delimiter < 0 ? args : args.slice(0, delimiter),
    options: { ...guestOptions, cpus: { type: "string", default: "5" }, "memory-mib": { type: "string", default: "256" },
      rounds: { type: "string", default: "5" }, out: { type: "string" }, json: { type: "boolean" },
      workload: { type: "string", default: "hash" }, "job-mib": { type: "string", default: "64" },
      "output-dir": { type: "string" }, manifest: { type: "string" },
      "local-providers": { type: "string" }, provider: { type: "string", multiple: true }, backend: { type: "string" },
    },
  });
  const mode = values.workload;
  if (mode !== "hash" && mode !== "command") throw new UsageError("--workload must be hash or command.");
  const backend = spanBackend(values.backend) ?? (mode === "hash" ? "wasm" : "native-vm");
  const rounds = Number(values.rounds);
  if (!/^\d+$/.test(values.rounds) || !Number.isSafeInteger(rounds) || rounds < 1) throw new UsageError("--rounds must be a positive integer");
  const jobMiB = Number(values["job-mib"]);
  if (!/^\d+$/.test(values["job-mib"]) || jobMiB < 1 || jobMiB > 4096) throw new UsageError("--job-mib must be an integer from 1 to 4096");
  const count = values["local-providers"];
  if (count !== undefined && count !== "2") throw new UsageError("--local-providers needs two providers.");
  if (values.provider && values.provider.length !== 2) throw new UsageError("Pass --provider twice, or use the two ready providers with the most cores.");
  if (mode === "command" && (!values.image || !values.manifest || !values["output-dir"] || !command[0] || backend !== "native-vm")) {
    throw new UsageError("The command workload needs native-vm, --image, --manifest, --output-dir and a command after --.");
  }
  if (mode === "hash" && (values.image || values.root || values.manifest || values["output-dir"] || command.length)) {
    throw new UsageError("The hash workload uses the base guest userland and its own command and manifest.");
  }
  const requested = parseGuestArguments(values, "fleet", mode === "hash" ? ["/bin/sh"] : command);
  if (requested.mounts.some(mount => mount.at === spanMount)) throw new UsageError(`The benchmark reserves the guest mount path ${spanMount}.`);
  const output = values["output-dir"] && spanOutputPath(values["output-dir"]);
  const manifest = values.manifest && parseSpanManifest(await readFile(values.manifest, "utf8"));
  const { request, image, container } = await resolveGuestRequest(requested.request, requested.image, signal);
  await using fixture = count === undefined ? undefined : await startLoopbackFleet(signal);
  if (fixture) await fixture.join("fleet-2");
  const home = fixture?.home ?? fabricHome();
  const directory = values.out === undefined ? resultsDir : resolve(values.out);
  const cpus = requested.request.size.cpus!;
  const localRoot = await mkdtemp(join(tmpdir(), "fabric-span-bench-"));
  try {
    const work = output && manifest ? { command: request.command, output, expected: manifest } : prepareSpanHashes(jobMiB);
    const run = async (archive: string | undefined) => {
      const fleet = await prepareFleetGuest(archive, { home, signal });
      let selected = await selectSpanProviders(fleet, values.provider);
      if (!values.provider) selected = selected.filter(({ capabilities }) => capabilities.backends.some(offer => offer.kind === backend))
        .sort((a, b) => b.capabilities.limits.cores - a.capabilities.limits.cores || a.capabilities.name.localeCompare(b.capabilities.name)).slice(0, 2);
      const [first, second] = selected;
      if (!first || !second) throw new Error(`The span benchmark needs two ready ${backend} providers.`);
      if (first.capabilities.limits.cores < 2 * cpus || second.capabilities.limits.cores < cpus) {
        throw new Error(`The span benchmark needs ${2 * cpus} cores on the first provider and ${cpus} on the second.`);
      }
      const providers = [first, second].map(({ capabilities: { id, name } }) => ({ id, name }));
      const a = providers[0]!, b = providers[1]!;
      const binaries = await prepareSpanMembers(fleet, selected, backend);
      const { sampleFleetHost } = await import(/* webpackIgnore: true */ "@fabric/bench/fleet");
      const sample = () => Promise.all([fleet.pool.sampleHost(a.id), fleet.pool.sampleHost(b.id), sampleFleetHost()] as const);
      const [hostA, hostB, clientHost] = await sample();
      const name = `span-bench-${randomUUID()}`;
      const { response, published } = await publishExport(home, { name, directory: localRoot, mode: "rw", allow: [a.id, b.id], ttlMs: 3_600_000 });
      try {
        const mounts = [...requested.mounts, parseMountArgument(`${name}:${spanMount}`)];
        const { deadlineMs } = requested;
        return await runSpanBenchmark({ rounds, cpus, root: localRoot, backend, providers: [a, b],
          physicalHosts: [hostA.identity, hostB.identity], workload: mode, work, signal,
          exporter: { providerId: published.exporter, host: clientHost.identity }, clientHost: clientHost.identity,
          method: ["fabric", "bench", "span", ...args].map(value => value.replaceAll("'", "'\\''")).map(value => /[^\w./=-]/.test(value) ? `'${value}'` : value).join(" "),
          async sampleLoad() {
            const observed = await sample();
            return [...new Map(observed.map(({ identity: { id }, loadAverage }) => [id, { hostId: id, loadAverage }])).values()];
          },
          async run({ providers, cpus, command, env, supervise }): Promise<SpanBenchAttempt> {
            const guest = { ...request, command, size: { ...request.size, cpus }, env: { ...request.env, ...env }, ...(archive && { root: archive }) };
            const origin = providers[0]!;
            if (supervise) {
              const diagnostics = new Map<string, Buffer[]>();
              const result = await runFleetSpan(fleet, binaries, providers, origin.id, guest, { home, mounts, backend, deadlineMs }, {
                signal, diagnostic(provider, bytes) {
                  if (!diagnostics.has(provider.id)) diagnostics.set(provider.id, []);
                  diagnostics.get(provider.id)!.push(bytes);
                  process.stderr.write(`[${provider.name}] ${bytes.toString()}`);
                },
              });
              const root = result.records.find(({ provider }) => provider.id === origin.id);
              const agentDiagnostics = providers.flatMap(provider => Buffer.concat(diagnostics.get(provider.id) ?? []).toString().split("\n")
                .filter(line => line.startsWith("fabric-span: member=")).map(text => ({ provider, text })));
              return { ...result, agentDiagnostics, ...(root && { work: { start: root.start, end: root.end } }) };
            }
            const submitted = performance.now();
            let accepted: number | undefined, booted: number | undefined;
            const job = await fleet.schedule(guest, { signal, provider: origin.id, backend, mounts, deadlineMs,
              onEvent(event) {
                if (event.type === "accepted") accepted = performance.now();
                if (event.type === "booted") booted = performance.now();
              },
            });
            const { outcome } = job;
            if ((outcome.status !== "done" && outcome.status !== "killed") || outcome.receipt.kind !== "guest") {
              return { exit: { error: describe(job) }, records: [], members: [], agentDiagnostics: [] };
            }
            const { receipt } = outcome;
            const start = booted === undefined ? undefined : performance.timeOrigin + booted;
            return { exit: outcome.status === "done" ? { status: outcome.exitCode } : { error: describe(job) }, records: [], agentDiagnostics: [],
              ...(start !== undefined && { work: { start, end: start + receipt.timings.execMs } }),
              members: [{ provider: origin, onlineCpus: receipt.placement.onlineCpus, backend: receipt.backend, processes: 1, cpuMs: null,
                transfers: receipt.transfers, timings: {
                  ...(accepted !== undefined && { admissionMs: accepted - submitted }),
                  ...(booted !== undefined && { bootedMs: booted - submitted }), guest: receipt.timings,
                } }],
            };
          },
        });
      } finally {
        response.destroy();
      }
    };
    const record = image && container ? await container.withImageArchive(image, signal, run) : await run(request.root);
    const path = await writeSpanRecord(record, directory);
    if (values.json) {
      console.log(JSON.stringify(record, null, 2));
      console.error(`Record written to ${path}`);
    } else {
      console.log(formatSpanReport(record));
      console.log(`Record written to ${path}`);
    }
    return record.summary.some(item => item.errors) || record.warmup.some(run => run.errors.length) ? 1 : 0;
  } finally {
    await rm(localRoot, { recursive: true, force: true });
  }
}
