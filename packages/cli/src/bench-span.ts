import { hash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { SpanBenchAttempt, SpanBenchmarkRecord, SpanBenchOptionsBase, SpanBenchRun } from "@fabric/bench/span";
import { fabricHome } from "@fabric/provider/provider-identity";
import { captureOutput } from "@fabric/contract";
import type { ScheduledJob } from "@fabric/client/provider-pool";
import { buildDir, resultsDir } from "./build-dir.ts";
import { describe, openFleet, prepareFleetGuest } from "./fleet.ts";
import { startLoopbackFleet } from "./loopback-fleet.ts";
import { parseMountArgument } from "./mount-argument.ts";
import { guestOptions, parseGuestArguments } from "./run.ts";
import { publishExport } from "./share.ts";
import { openFleetSpan, prepareSpanMembers, rootCommand, runFleetSpan, selectSpanProviders, spanBackend, spanRootFits } from "./span.ts";
import { stagingDirectory } from "./staging.ts";
import { UsageError } from "./usage.ts";

export async function spanBenchCommand(args: string[], signal: AbortSignal) {
  const { fingerprintSpanRuntime, formatSpanReport, openSpanRecord, mixJobs, realJobs, mixProcessLabel, parseSpanManifest, prepareSpanHashes, prepareSpanMix, runSpanBenchmark, spanMount, spanOutputPath, spanPlan, spanExitStatusFor } =
    await import(/* webpackIgnore: true */ "@fabric/bench/span");
  const delimiter = args.indexOf("--");
  const command = delimiter < 0 ? [] : args.slice(delimiter + 1);
  const { values } = parseArgs({
    args: delimiter < 0 ? args : args.slice(0, delimiter),
    options: { ...guestOptions, cpus: { type: "string", default: "5" }, "memory-mib": { type: "string" },
      timeout: { type: "string" }, rounds: { type: "string", default: "5" }, out: { type: "string" }, json: { type: "boolean" },
      workload: { type: "string", default: "hash" }, tier: { type: "string" }, "job-mib": { type: "string", default: "64" },
      "output-dir": { type: "string" }, manifest: { type: "string" },
      "no-warmup": { type: "boolean" }, "max-runs": { type: "string" }, only: { type: "string" }, "batch-rounds": { type: "string" },
      "matched-controls": { type: "boolean" }, "remote-job": { type: "string", multiple: true },
      "local-providers": { type: "string" }, provider: { type: "string", multiple: true }, backend: { type: "string" },
    },
  });
  const mode = values.workload;
  if (mode !== "hash" && mode !== "command" && mode !== "mix") throw new UsageError("--workload must be mix, hash or command.");
  const tier = values.tier ?? (mode === "mix" ? "real" : "base");
  if (tier !== "base" && tier !== "real") throw new UsageError("--tier must be base or real.");
  if (values.tier && mode !== "mix") throw new UsageError("--tier requires --workload mix.");
  const requestedJobs = values["remote-job"] ?? [];
  if (requestedJobs.length && mode !== "mix") throw new UsageError("--remote-job requires --workload mix.");
  const jobs = tier === "real" ? realJobs : mixJobs;
  const remoteJobs = jobs.map(job => job.id).filter(id => id !== "probe" && requestedJobs.includes(id));
  if (remoteJobs.length !== requestedJobs.length) {
    throw new UsageError(`--remote-job needs distinct workload jobs from the ${tier} tier. The probe cannot be selected.`);
  }
  const backend = spanBackend(values.backend) ?? (mode === "command" || tier === "real" ? "native-vm" : "wasm");
  const rounds = Number(values.rounds);
  if (!/^\d+$/.test(values.rounds) || !Number.isSafeInteger(rounds) || rounds < 1) throw new UsageError("--rounds must be a positive integer");
  const maxRuns = values["max-runs"] === undefined ? undefined : Number(values["max-runs"]);
  if (maxRuns !== undefined && (!/^\d+$/.test(values["max-runs"]!) || maxRuns < 1)) throw new UsageError("--max-runs must be a positive integer");
  const batchRounds = values["batch-rounds"] === undefined ? undefined : Number(values["batch-rounds"]);
  if (batchRounds !== undefined && (!/^\d+$/.test(values["batch-rounds"]!) || batchRounds < 1 || batchRounds > rounds)) {
    throw new UsageError("--batch-rounds must be a positive integer no larger than --rounds");
  }
  if (batchRounds !== undefined && values.workload !== "mix") throw new UsageError("--batch-rounds requires --workload mix.");
  const jobMiB = Number(values["job-mib"]);
  if (!/^\d+$/.test(values["job-mib"]) || jobMiB < 1 || jobMiB > 4096) throw new UsageError("--job-mib must be an integer from 1 to 4096");
  const count = values["local-providers"];
  const validCount = (n: number, allowThree: boolean) => n === 2 || allowThree && n === 3;
  if (count !== undefined && (!/^[23]$/.test(count) || !validCount(Number(count), mode === "mix"))) {
    throw new UsageError("--local-providers needs two providers, or three for mix.");
  }
  const allowThreeNamed = mode !== "command";
  if (values.provider && !validCount(values.provider.length, allowThreeNamed)) {
    throw new UsageError(allowThreeNamed ? "Pass --provider two or three times." : "Pass --provider twice.");
  }
  const members = values.provider?.length ?? Number(count ?? 2);
  if (count !== undefined && members !== Number(count)) throw new UsageError("Select all of the loopback providers.");
  if (mode === "command" && (!values.image || !values.manifest || !values["output-dir"] || !command[0] || backend !== "native-vm")) {
    throw new UsageError("The command workload needs native-vm, --image, --manifest, --output-dir and a command after --.");
  }
  if (mode === "hash" && (values.image || values.root || values.manifest || values["output-dir"] || command.length)) {
    throw new UsageError("The hash workload uses the base guest userland and its own command and manifest.");
  }
  if (mode === "mix") {
    if (command.length || values.manifest || values["output-dir"]) throw new UsageError("The mix workload has its own commands and expected files.");
    if (tier === "base" && (values.image || values.root)) throw new UsageError("The base mix uses the guest's BusyBox userland.");
    if (tier === "real" && (backend !== "native-vm" || !values.image && !values.root)) {
      throw new UsageError("The real mix needs native-vm and the span mix tools image through --image or --root.");
    }
  }
  const requested = parseGuestArguments({ ...values, "memory-mib": values["memory-mib"] ?? (tier === "real" ? "4096" : "256") }, "fleet", mode === "command" ? command : ["/bin/sh"]);
  if (requested.mounts.some(mount => mount.at === spanMount)) throw new UsageError(`The benchmark reserves the guest mount path ${spanMount}.`);
  const output = values["output-dir"] && spanOutputPath(values["output-dir"]);
  const manifest = values.manifest && parseSpanManifest(await readFile(values.manifest, "utf8"));
  await using fixture = count === undefined ? undefined : await startLoopbackFleet(signal);
  if (fixture) for (let i = 2; i <= members; i++) await fixture.join(`fleet-${i}`);
  const home = fixture?.home ?? fabricHome();
  const directory = values.out === undefined ? resultsDir : resolve(values.out);
  const cpus = requested.request.size.cpus!;
  const localRoot = await mkdtemp(join(await stagingDirectory(home, "span-bench"), "root-"));
  let opened: Awaited<ReturnType<typeof openSpanRecord>> | undefined;
  try {
    const mix = mode === "mix" ? await prepareSpanMix(localRoot, tier, await readFile(join(buildDir, "span/linux-arm64/mix-work"))) : undefined;
    if (mix && remoteJobs.length) mix.remoteJobs = remoteJobs;
    const work = mix ?? (output && manifest ? { command: requested.request.command!, output, expected: manifest } : prepareSpanHashes(jobMiB));
    const run = async () => {
      const { deadlineMs } = requested;
      const rootDeadline = performance.now() + deadlineMs;
      await using fleet = await openFleet({ home, signal, rootDeadline, roots: requested.image !== undefined || requested.request.root !== undefined });
      let selected = await selectSpanProviders(fleet, values.provider, requested.architecture);
      if (!values.provider) selected = selected.filter(({ capabilities }) => capabilities.backends.some(offer => offer.kind === backend))
        .sort((a, b) => b.capabilities.limits.cores - a.capabilities.limits.cores || a.capabilities.name.localeCompare(b.capabilities.name)).slice(0, members);
      const { request, image } = await prepareFleetGuest(fleet, requested.request, requested.image, requested.architecture, signal, selected);
      spanRootFits(selected, fleet.architecture);
      const [first, second, ...others] = selected;
      if (!first || !second || selected.length !== members) throw new Error(`The span benchmark needs ${members} ready ${backend} providers.`);
      const provider = ({ capabilities: { id, name } }: typeof first) => ({ id, name });
      const providers = [provider(first), provider(second), ...others.map(provider)] as const;
      const binaries = await prepareSpanMembers(selected, backend);
      const { sampleFleetHost } = await import(/* webpackIgnore: true */ "@fabric/bench/fleet");
      const sample = () => Promise.all([sampleFleetHost(), ...providers.map(p => fleet.pool.sampleHost(p.id))]);
      const [clientHost, ...physical] = await sample();
      if (!clientHost) throw new Error("Missing client host identity.");
      const name = `span-bench-${randomUUID()}`;
      const { response, published } = await publishExport(home, { name, directory: localRoot, mode: "rw", allow: providers.map(p => p.id), ttlMs: tier === "real" ? 21_600_000 : 3_600_000 }, undefined, signal);
      try {
        const mounts = [...requested.mounts, parseMountArgument(`${name}:${spanMount}`)];
        // Preparation belongs to the first attempt. Each later attempt gets its own admission budget.
        let firstAttempt = true;
        function attemptDeadline() {
          if (!firstAttempt) return performance.now() + deadlineMs;
          firstAttempt = false;
          return rootDeadline;
        }
        const guestFor = ({ cpus, command, env, memoryMiB, matched }: SpanBenchRun & { matched?: true }) =>
          ({ ...request, command, size: { ...request.size, cpus, ...(memoryMiB !== undefined &&
            { memoryMiB: matched ? memoryMiB : Math.min(memoryMiB, request.size.memoryMiB ?? memoryMiB) }) },
          env: { ...request.env, ...env } });

        function ordinary(job: ScheduledJob, timings: { submitted: number; accepted?: number; booted?: number }): SpanBenchAttempt {
          const { outcome, provider } = job;
          if ((outcome.status !== "done" && outcome.status !== "killed") || outcome.receipt.kind !== "guest" || !provider) {
            return { exit: { error: describe(job) }, records: [], members: [], agentDiagnostics: [], ...(provider && { provider }) };
          }
          const { receipt } = outcome;
          const { submitted, accepted, booted } = timings;
          const start = booted === undefined ? undefined : performance.timeOrigin + booted;
          return { exit: outcome.status === "done" ? { status: outcome.exitCode } : { error: describe(job) }, records: [], agentDiagnostics: [],
            provider, stderr: outcome.stderr, ...(start !== undefined && { work: { start, end: start + receipt.timings.execMs } }),
            members: [{ provider, onlineCpus: receipt.placement.onlineCpus, backend: receipt.backend, processes: 1, cpuMs: null,
              transfers: receipt.transfers, timings: {
                ...(accepted !== undefined && { admissionMs: accepted - submitted }),
                ...(booted !== undefined && { bootedMs: booted - submitted }), guest: receipt.timings,
              } }],
          };
        }

        const common: SpanBenchOptionsBase = {
          rounds, cpus, root: localRoot, backend, providers, physicalHosts: physical.map(p => p.identity), signal,
          exporter: { providerId: published.exporter, host: clientHost.identity }, clientHost: clientHost.identity,
          execution: {
            memoryMiB: request.size.memoryMiB!, deadlineMs, env: request.env ?? {}, mounts: requested.mounts,
            ...(request.cwd !== undefined && { cwd: request.cwd }), ...(request.user !== undefined && { user: request.user }),
            ...(request.timeoutMs !== undefined && { timeoutMs: request.timeoutMs }),
            ...(fleet.root && { rootSha256: fleet.root.sha256 }), ...(image && { imageIdentity: image.identity }),
            agentSha256: hash("sha256", binaries.agent),
            runnerSha256: await fingerprintSpanRuntime(new URL(import.meta.url), {
              "@fabric/application": import.meta.resolve("@fabric/application"),
              "@fabric/bench": import.meta.resolve("@fabric/bench"),
              "@fabric/cli": import.meta.resolve("@fabric/cli"),
              "@fabric/client": import.meta.resolve("@fabric/client"),
              "@fabric/contract": import.meta.resolve("@fabric/contract"),
              "@fabric/guest": import.meta.resolve("@fabric/guest"),
              "@fabric/peer": import.meta.resolve("@fabric/peer"),
              "@fabric/provider": import.meta.resolve("@fabric/provider"),
            }),
            providers: selected.map(({ capabilities: { id, release, backends, limits } }) => {
              const offer = backends.find(offer => offer.kind === backend);
              if (!offer || offer.kind === "process") throw new Error(`Provider ${id} no longer offers ${backend}.`);
              return { id, release: release.artifactManifest, backend: offer, limits };
            }),
          },
          method: ["fabric", "bench", "span", ...args].map(value => value.replaceAll("'", "'\\''")).map(value => /[^\w./=-]/.test(value) ? `'${value}'` : value).join(" "),
          async sampleLoad() {
            const observed = await sample();
            return [...new Map(observed.map(({ identity: { id }, loadAverage }) => [id, { hostId: id, loadAverage }])).values()];
          },
          async run({ providers: targets, cpus, command, env, supervise, memoryMiB, matched, repeat }) {
            const guest = guestFor({ cpus, command, env, ...(memoryMiB !== undefined && { memoryMiB }), ...(matched && { matched }) });
            const origin = targets[0]!;
            if (supervise) {
              const diagnostics = new Map<string, Buffer[]>();
              const output = captureOutput();
              const settings = { home, mounts, backend, deadlineAt: attemptDeadline() };
              const io = {
                signal, ...(mix && { processLabel: mixProcessLabel }),
                diagnostic(provider: typeof origin, bytes: Buffer) {
                  if (!diagnostics.has(provider.id)) diagnostics.set(provider.id, []);
                  diagnostics.get(provider.id)!.push(bytes);
                  process.stderr.write(`[${provider.name}] ${bytes.toString()}`);
                },
              };
              const clock = () => performance.timeOrigin + performance.now();
              const outputIo = (capture: ReturnType<typeof captureOutput>) => ({
                output(fd: 1 | 2, bytes: Buffer) { if (fd === 2) capture.append("stderr", bytes); },
              });
              const attempt = matched ? await (async () => {
                const start = clock();
                const { timeoutMs, ...memberRequest } = guest;
                const span = await openFleetSpan(fleet, binaries, targets, origin.id, memberRequest, settings, io);
                const ready = await span.ready();
                if ("error" in ready) {
                  const report = await span.close();
                  return { ...report, exit: { error: ready.error } };
                }
                const opened = clock();
                let first, steady, firstDone = opened, measured = opened;
                const repeatedOutput = captureOutput();
                let report;
                try {
                  first = await span.run(rootCommand(guest), { ...outputIo(output),
                    ...(timeoutMs !== undefined && { signal: AbortSignal.timeout(timeoutMs) }) });
                  firstDone = measured = clock();
                  if (repeat) {
                    steady = await span.run(rootCommand({ ...guest, env: { ...guest.env, ...repeat.env } }), { ...outputIo(repeatedOutput),
                      ...(timeoutMs !== undefined && { signal: AbortSignal.timeout(timeoutMs) }) });
                    measured = clock();
                  }
                } finally { report = await span.close(); }
                return { ...report, records: first.records, exit: first.exit, work: { start: opened, end: firstDone },
                  lifecycle: { openMs: opened - start, firstMs: firstDone - opened, closeMs: clock() - measured,
                    ...(steady && { steadyMs: measured - firstDone, steady: { ...steady, stderr: repeatedOutput.finish().stderr } }) } };
              })() : await runFleetSpan(fleet, binaries, targets, origin.id, guest, settings, { ...io, ...(mix && outputIo(output)) });
              const first = attempt.records.find(({ provider }) => provider.id === origin.id);
              const agentDiagnostics = targets.flatMap(provider => Buffer.concat(diagnostics.get(provider.id) ?? []).toString().split("\n")
                .filter(line => /^fabric-span: (?:member|boot-id)=/.test(line)).map(text => ({ provider, text })));
              return { ...attempt, agentDiagnostics, stderr: output.finish().stderr,
                ...(!matched && first && { work: { start: first.start, end: first.end } }) };
            }
            const timings: { submitted: number; accepted?: number; booted?: number } = { submitted: performance.now() };
            const job = await fleet.schedule(guest, { signal, provider: origin.id, backend, mounts, deadlineAt: attemptDeadline(),
              onEvent(event) {
                if (event.type === "accepted") timings.accepted = performance.now();
                if (event.type === "booted") timings.booted = performance.now();
              },
            });
            const outcome = ordinary(job, timings);
            return matched && timings.booted !== undefined
              ? { ...outcome, work: { start: performance.timeOrigin + timings.booted, end: performance.timeOrigin + performance.now() } }
              : outcome;
          },
        };
        const plan = spanPlan({ ...common, workload: mode, work, ...(mode === "mix" && { tier }),
          ...(batchRounds !== undefined && { batchRounds }), warmup: !values["no-warmup"], ...(values["matched-controls"] && { matchedControls: true }) });
        opened = await openSpanRecord(directory, plan);
        if (!plan.resumable) console.error("Additional live mounts start a new benchmark series because their inputs can change.");
        if (opened.complete) return undefined;
        const progress = { warmup: !values["no-warmup"], ...(batchRounds !== undefined && { batchRounds }), ...(opened.previous && { previous: opened.previous }), ...(maxRuns !== undefined && { maxRuns }),
          ...(values["matched-controls"] && { matchedControls: true }),
          ...(values.only !== undefined && { only: values.only.split(",") }),
          async onRun(record: SpanBenchmarkRecord) {
            const path = await opened!.write(record);
            console.error(`Run ${record.runs.length + record.warmup.length + (record.mix?.alone.length ?? 0)} written to ${path}, ${record.remaining} remain`);
          } };
        if (mode !== "mix") return await runSpanBenchmark({ ...common, ...progress, workload: mode, work });
        if (!mix) throw new Error("The span mix fixtures were not prepared.");
        return await runSpanBenchmark({ ...common, ...progress, workload: "mix", work: mix,
          async runBatch(requests) {
            const submitted = performance.now();
            const timings = requests.map((): { submitted: number; accepted?: number; booted?: number } => ({ submitted }));
            const results = await fleet.scheduleMany(requests.map(guestFor), { signal, backend, mounts, deadlineAt: attemptDeadline(),
              providers: new Set(providers.map(p => p.id)), onEvent(index, event) {
                const item = timings[index]!;
                if (event.type === "accepted") item.accepted = performance.now();
                if (event.type === "booted") item.booted = performance.now();
              },
            });
            return results.map(job => ordinary(job, timings[job.index]!));
          },
        });
      } finally {
        response.destroy();
      }
    };
    const record = await run();
    if (!record) {
      console.log(`${opened!.path()} already holds every planned run. Use another --out directory for a new series.`);
      if (opened!.exitStatus !== 0) console.error("The saved series contains failed runs.");
      return opened!.exitStatus;
    }
    const path = await opened!.write(record);
    if (values.json) {
      console.log(JSON.stringify(record, null, 2));
      console.error(`Record written to ${path}`);
    } else {
      console.log(formatSpanReport(record));
      console.log(`Record written to ${path}`);
    }
    return spanExitStatusFor({ warmup: record.warmup, runs: record.runs, alone: record.mix?.alone ?? [] });
  } finally {
    await rm(localRoot, { recursive: true, force: true });
  }
}
