import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { MAX_JSON_BYTES } from "@fabric/contract";
import { membershipWire } from "@fabric/contract/membership";
import { fingerprintDirectory } from "../src/fingerprint.ts";
import { realScripts } from "../src/span-mix-real.ts";
import { mixCommand, mixJobCommand, mixProbeOverlap, readMixObservation } from "../src/span-mix.ts";
import { formatSpanReport, openSpanRecord, hashJobs, mixJobs, mixProcessLabel, parseSpanManifest, prepareSpanHashes, prepareSpanMix, runSpanBenchmark, spanExitStatusFor, spanMount, spanPlan } from "@fabric/bench/span";

const digest = value => createHash("sha256").update(value).digest("hex");
const exec = promisify(execFile);

const hostIdentity = id => ({ id, hardwareModel: "fixture", cores: 10, platform: "linux", architecture: "arm64" });
const executionFor = (providers, backend = "wasm") => ({
  memoryMiB: 256, deadlineMs: 60_000, env: {}, mounts: [], agentSha256: digest("agent"), runnerSha256: digest("runner"),
  providers: providers.map(({ id }) => ({ id, release: digest("release"),
    backend: backend === "wasm" ? { kind: "wasm", cost: "emulated", jit: true, wasmKernel: "a".repeat(64) }
      : { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "a".repeat(64) },
    limits: { cores: 10, capacitySlots: 10, maxGuestMemoryMiB: 4096, maxSeconds: 120 },
  })),
});
const memberAccounting = provider => ({ provider,
  text: `fabric-span: member=${provider.name} spawned=0 supervised=0 exec-local=0 exec-remote=0 reasons= outstanding=0`,
});

test("span benchmark rotates arms, verifies actual files and records every attempt", async t => {
  const root = await mkdtemp(join(tmpdir(), "test-span-bench-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prepared = prepareSpanHashes(2);
  assert.equal(prepared.expected.size, hashJobs);
  assert.equal(prepared.command.at(-1), String(2 << 20));
  const stream = digest(Buffer.concat([Buffer.from("12\n"), Buffer.alloc(2 << 20)]));
  assert.equal(prepared.expected.get("12.sha256"), digest(`${stream}  -\n`));
  assert.throws(() => parseSpanManifest(JSON.stringify({ "../escape": "a".repeat(64) })), /relative span output path/);
  assert.throws(() => parseSpanManifest('{"a":"no hash"}'), /Invalid SHA-256/);

  const expected = parseSpanManifest(JSON.stringify({ "a.txt": digest("a"), "b.txt": digest("b") }));
  const providers = [{ id: "a", name: "alpha" }, { id: "b", name: "beta" }];
  const calls = [];
  const outputPaths = new Set();
  let spanAttempts = 0;
  const host = id => ({ id, hardwareModel: "fixture", cores: 10, platform: "linux", architecture: "arm64" });
  const record = await runSpanBenchmark({
    root, providers, rounds: 2, cpus: 5, backend: "wasm", workload: "command",
    execution: executionFor(providers),
    work: { expected, command: ["/bin/build"], output: "output" }, method: "fabric bench span --rounds 2",
    physicalHosts: [host("A"), host("B")], exporter: { providerId: "exporter", host: host("C") }, clientHost: host("C"),
    sampleLoad: async () => ["A", "B", "C"].map(hostId => ({ hostId, loadAverage: [1, 2, 3] })),
    signal: t.signal,
    async run({ providers: members, cpus, env, supervise, command }) {
      assert.deepEqual(command, ["/bin/build"]);
      calls.push({ names: members.map(member => member.name), cpus, supervise });
      const output = join(root, env.FABRIC_SPAN_OUTPUT.slice(spanMount.length + 1));
      assert.equal(outputPaths.has(output), false);
      assert.deepEqual(readdirSync(output), []);
      outputPaths.add(output);
      for (const [index, name] of [...expected.keys()].entries()) {
        const data = cpus === 10 && index === 0 ? "incorrect" : name[0];
        await writeFile(join(output, name), data);
      }
      if (supervise) spanAttempts++;
      return { exit: { status: 0 }, records: supervise ? members.map(provider => ({ provider, id: provider.id, userMs: 1,
        exit: spanAttempts === 3 && provider.id === "b" ? { error: "could not start" } : { status: 0 } })) : [],
        work: { start: 10, end: supervise ? 12 : 14 },
        agentDiagnostics: supervise ? [{ provider: members[0], text: "fabric-span: member=alpha exec-local=2 exec-remote=1" }] : [],
        members: members.map(provider => ({ provider, backend: { kind: "wasm", wasmKernel: "a".repeat(64) }, cpuMs: 1,
          processes: 1, timings: { admissionMs: 1000 } })) };
    },
  });
  assert.deepEqual(record.warmup.map(run => run.arm), ["one", "wide", "span"]);
  assert.deepEqual(record.runs.map(run => run.arm), ["wide", "span", "one", "span", "one", "wide"]);
  assert.equal(outputPaths.size, 9);
  assert.deepEqual(record.kernels, ["a".repeat(64)]);
  assert.deepEqual(calls.slice(0, 3), [
    { names: ["alpha"], cpus: 5, supervise: false },
    { names: ["alpha"], cpus: 10, supervise: false },
    { names: ["alpha", "beta"], cpus: 5, supervise: true },
  ]);
  const one = record.runs.find(run => run.arm === "one");
  assert.equal(one.records.length, 0);
  assert.deepEqual(one.roots, [{ status: 0 }]);
  assert.deepEqual(one.hashes, [...expected].map(([path, sha256]) => ({ path, sha256 })));
  assert.equal(one.workMs, 4);
  assert.deepEqual(one.loadAfter.map(load => load.hostId), ["A", "B", "C"]);
  assert.deepEqual(record.exporter, { providerId: "exporter", host: host("C") });
  assert.match(record.armMeasurements.one, /ordinary 5-vCPU fleet guest/);
  assert.match(record.armMeasurements.wide, /ordinary 10-vCPU fleet guest/);
  assert.match(record.armMeasurements.span, /supervised root/);
  const validSpan = record.runs.find(run => run.arm === "span" && !run.errors.length);
  assert.deepEqual(validSpan.memberReceipts.map(({ provider, processes }) => [provider.name, processes]), [["alpha", 1], ["beta", 1]]);
  assert.match(validSpan.agentDiagnostics[0].text, /exec-local=2/);
  const invalidSpan = record.runs.find(run => run.arm === "span" && run.errors.length);
  assert.deepEqual(invalidSpan.errors, ["Expected successful work on every remote physical host"]);
  assert.equal(invalidSpan.memberReceipts[1].processes, 1, "a refused dispatch does not prove placement");
  assert.equal(invalidSpan.hashes.length, 2);
  assert.deepEqual(record.summary.map(({ files, errors }) => [files, errors]), [[4, 0], [0, 2], [2, 1]]);
  assert.equal(record.summary[1].medianMs, null);
  assert.deepEqual(record.summary[2].rangeMs, [2, 2]);
  assert.equal(record.summary[2].speedupOverOne, null, "one failed round invalidates the comparison");
  assert.equal(record.comparisons, undefined);
  assert.doesNotMatch(formatSpanReport(record), /2\.00x over one/);
  assert.deepEqual(await readdir(root), []);
  const opened = await openSpanRecord(root, record.plan);
  const saved = membershipWire.document(await readFile(await opened.write(record)));
  assert.equal(saved.mode, "span");
  assert.ok(saved.scope);
  assert.deepEqual(saved.method, record.method);
  assert.deepEqual(saved.kernels, record.kernels);
  const reopened = await openSpanRecord(root, record.plan);
  assert.equal(reopened.complete, true);
  assert.equal(reopened.exitStatus, 1);
  assert.equal(reopened.exitStatus, spanExitStatusFor({ warmup: record.warmup, runs: record.runs, alone: [] }));
});

for (const backend of ["wasm", "native-vm"]) test(`mixed span keeps job evidence and CPU requests on ${backend}`, async t => {
  const root = await mkdtemp(join(tmpdir(), "test-span-mix-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const providers = ["a", "b", "c"].map(id => ({ id, name: id }));
  const physicalHosts = providers.map(({ id }) => ({ id, hardwareModel: "fixture", cores: 20, platform: "linux", architecture: "arm64" }));
  const expected = new Map(mixJobs.map(({ id }) => [`${id}/proof`, digest(id)]));
  const runPath = path => join(root, path.slice(spanMount.length + 1));
  const calls = [];
  assert.equal(mixProcessLabel(["OTHER=private", "FABRIC_SPAN_MIX_JOB=build"]), "build");
  assert.equal(mixProcessLabel(["FABRIC_SPAN_MIX_JOB=private"]), undefined);

  async function finish(id, env, { alone = false, fail = false } = {}) {
    const dir = join(runPath(env.FABRIC_SPAN_RUN), id);
    const out = join(runPath(env.FABRIC_SPAN_OUTPUT), id);
    await mkdir(dir);
    await mkdir(out);
    await writeFile(join(dir, "start"), "5.00 5.00\n");
    await writeFile(join(dir, "result"), `${alone ? "6.00" : "7.00"} ${fail ? 1 : 0}\n`);
    if (id === "probe") {
      await writeFile(join(dir, "samples"), "count 100\n" + Array.from({ length: 100 }, (_, i) => `${(i + 1) * 50} ${(i + 1) * 10000}\n`).join(""));
    }
    if (fail) await writeFile(join(dir, "stderr"), "shared program: cannot execute\n");
    else await writeFile(join(out, "proof"), id === "threads" ? gzipSync(id) : id);
  }
  const result = (members, exit = { status: 0 }) => ({
    exit, records: [], work: { start: 10, end: 20 }, agentDiagnostics: [],
    members: members.map(provider => ({ provider, backend: backend === "wasm"
      ? { kind: "wasm", wasmKernel: "a".repeat(64) } : { kind: "native-vm", nativeLinuxImage: "a".repeat(64) }, processes: 1 })),
  });
  let spans = 0;
  const execution = executionFor(providers, backend);
  execution.providers[0].limits.cores = 15;
  const record = await runSpanBenchmark({
    root, providers, physicalHosts, rounds: 2, batchRounds: 1, cpus: 5, backend, workload: "mix",
    execution,
    work: { command: ["/bin/together"], expected, decode: new Map([["threads/proof", "gzip"]]), output: "out", tier: "base", jobs: mixJobs, inputHashes: { helper: digest("fixture"), scripts: digest("scripts"), tree: digest("inputs"), package: digest("package") } },
    method: "fabric bench span --workload mix",
    exporter: { providerId: "a", host: physicalHosts[0] }, clientHost: physicalHosts[0],
    sampleLoad: async () => physicalHosts.map(({ id }) => ({ hostId: id, loadAverage: [1, 2, 3] })),
    signal: t.signal,
    async run({ command, cpus, providers: members, env, supervise }) {
      const solo = mixJobs.find(({ id }) => command[0] === `${spanMount}/mix-input/${id}`);
      const alone = solo !== undefined;
      const span = supervise ? ++spans : 0;
      const failedBuild = span === 3;
      calls.push({ alone: Boolean(alone), cpus, members: members.map(m => m.id) });
      for (const { id } of solo ? [solo] : mixJobs) await finish(id, env, { alone, fail: failedBuild && id === "build" });
      const run = result(members, { status: failedBuild ? 1 : 0 });
      if (!supervise) return run;
      // The warm-up span places nothing on another member.
      return { ...run,
        records: span === 1 ? [] : [
          { id: "remote", provider: members[2], argv0: `${spanMount}/mix-input/threads`, label: "threads", exit: { status: 0 } },
          { id: "peer", provider: members[1], argv0: `${spanMount}/mix-input/package`, label: "package", exit: { status: 0 } },
        ],
        agentDiagnostics: members.map(memberAccounting),
      };
    },
    async runBatch(requests) {
      assert.deepEqual(requests.map(r => r.cpus), [5, 5, 4, 1, 1, 1, 1]);
      return Promise.all(requests.map(async ({ command, env }, i) => {
        const id = mixJobs[i].id;
        assert.equal(command[0], `${spanMount}/mix-input/${id}`);
        await finish(id, env);
        const provider = providers[i % providers.length];
        return { ...result([provider]), provider };
      }));
    },
  });
  for (const call of calls.slice(0, 7)) assert.deepEqual(call, { alone: true, cpus: 5, members: ["a"] });
  assert.equal(calls[7].alone, false);
  assert.deepEqual(record.mix.alone.map(run => [run.arm, run.job, run.jobs.length]), mixJobs.map(({ id }) => ["alone", id, 1]));
  assert.ok(record.mix.alone.every(({ jobs: [job], errors, loadBefore, loadAfter }) => job.durationMs === 1000 && job.outputCorrect &&
    job.slowdown === null && !errors.length && loadBefore.length === 3 && loadAfter.length === 3));
  assert.equal(record.complete, true);
  assert.equal(record.remaining, 0);
  assert.deepEqual(record.warmup.map(run => run.arm), ["one", "wide", "span", "batch"]);
  assert.deepEqual(record.runs.map(run => `${run.round} ${run.arm}`), ["1 wide", "1 span", "1 batch", "1 one", "2 span", "2 one", "2 wide"]);
  assert.equal(record.plan.batchRounds, 1);
  assert.ok(record.method.includes("The batch arm runs in the first 1 of the 2 measured rounds."));
  assert.ok(calls.some(call => call.cpus === 15 && call.members.length === 1));
  const span = record.runs.find(run => run.arm === "span" && !run.errors.length);
  const threads = span.jobs.find(job => job.id === "threads");
  assert.deepEqual(threads.providers, [providers[2]]);
  assert.deepEqual(threads.routed, ["remote"]);
  assert.equal(threads.slowdown, 2);
  assert.equal(span.hashes.find(file => file.path === "threads/proof").decodedSha256, digest("threads"));
  assert.equal(span.agentDiagnostics.length, 3);
  assert.equal(span.loadBefore.length, 3);
  assert.equal(span.loadAfter.length, 3);
  const { sampleCount, p50Ms, p95Ms, p99Ms } = span.jobs.find(job => job.id === "probe").probe;
  assert.deepEqual({ sampleCount, p50Ms, p95Ms, p99Ms }, { sampleCount: 100, p50Ms: .5, p95Ms: .95, p99Ms: .99 });
  const failed = record.runs.find(run => run.arm === "span" && run.errors.length);
  assert.equal(failed.jobs.find(job => job.id === "build").stderr, "shared program: cannot execute");
  assert.equal(failed.jobs.find(job => job.id === "build").outputCorrect, false);
  assert.ok(failed.jobs.filter(job => job.id !== "build").every(job => job.outputCorrect));
  assert.ok(record.warmup.find(run => run.arm === "span").errors.includes("Expected successful work on every remote physical host"));
  const batch = record.runs.find(run => run.arm === "batch");
  assert.deepEqual(batch.jobs.find(job => job.id === "build").providers, [providers[1]]);
  const spanSummary = record.summary.find(item => item.arm === "span").jobs;
  assert.deepEqual(spanSummary.find(job => job.id === "build"), { id: "build", aloneMs: 1000, passed: 1, failed: 1,
    medianMs: 2000, rangeMs: [2000, 2000], medianSlowdown: 2, slowdownRange: [2, 2], placements: { a: 1 } });
  assert.deepEqual(spanSummary.find(job => job.id === "threads").placements, { c: 2 });
  assert.deepEqual(spanSummary.find(job => job.id === "probe").probe, { p50Ms: .5, p95Ms: .95, p99Ms: .99, worstP99Ms: .99 });
  assert.match(formatSpanReport(record), /^ {2}probe {2}2\.0 s median · 2\.00x alone · late p50 0\.50 p95 0\.95 p99 0\.99 ms · a 2 · 0 failed$/m);
  assert.ok(record.doesNotShow.some(line => line.includes("supervised members share writable scratch and seal their root")));
  assert.ok(!record.method.some(line => line.startsWith("Temporary:")));
  assert.deepEqual(await readdir(root), []);
});

test("mixed Span timing requires a successful tagged workload and every member's final tally", async t => {
  const root = await mkdtemp(join(tmpdir(), "test-span-mix-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const providers = ["a", "b", "c"].map(id => ({ id, name: id }));
  const physicalHosts = ["A", "B", "A"].map(hostIdentity);
  const jobs = mixJobs.filter(({ id }) => id === "probe" || id === "threads");
  const expected = new Map(jobs.map(({ id }) => [`${id}/proof`, digest(id)]));
  const records = label => [{ id: "exec", provider: providers[1], argv0: "/bin/sha256sum", label, exit: { status: 0 } }];
  const complete = [
    { provider: providers[0], text: "fabric-span: member=a spawned=0 supervised=1 exec-local=3 exec-remote=1 reasons=agent:1,busy:1,free-cpu:2 outstanding=0" },
    { provider: providers[1], text: "fabric-span: member=b spawned=1 supervised=0 exec-local=0 exec-remote=0 reasons= outstanding=0" },
    memberAccounting(providers[2]),
  ];
  const boot = { provider: providers[2], text: "fabric-span: boot-id=00000003-0000-0000-0000-000000000000" };
  const missing = "Missing agent accounting from c";
  const placement = "Expected successful work on every remote physical host";
  const withoutLastTally = complete.slice(0, 2);
  const partial = { ...complete[2], text: complete[2].text.split(" reasons=")[0] };
  const cases = [
    ["a child cannot stand in for a requested job", records("threads"), complete, "Expected remote mix job: threads", ["threads"]],
    ["an alias cannot stand in for a requested job", [
      ...records("threads"),
      { ...records("threads")[0], argv0: mixJobCommand("threads")[0], provider: providers[2] },
    ], complete, "Expected remote mix job: threads", ["threads"]],
    ["a requested job runs remotely", [
      { ...records("threads")[0], argv0: mixJobCommand("threads")[0] },
    ], complete, undefined, ["threads"]],
    ["successful placement on an alias of the origin host", [{ ...records("threads")[0], provider: providers[2] }], complete, placement],
    ["probe placement", records("probe"), complete, placement],
    ["unselected job placement", records("build"), complete, placement],
    ["unlabelled placement", records(undefined), complete, placement],
    ["boot-only accounting", records("threads"), [...withoutLastTally, boot], missing],
    ["partial accounting", records("threads"), [...withoutLastTally, partial], missing],
    ["wrong provider accounting", records("threads"), [...withoutLastTally, { ...complete[2], provider: { ...providers[2], id: "foreign" } }], missing],
    ["wrong member accounting", records("threads"), [...withoutLastTally, { ...complete[1], provider: providers[2] }], missing],
    ["only successful processes count toward job placement", [
      ...records("threads"),
      { id: "failed", provider: providers[2], argv0: mixJobCommand("threads")[0], label: "threads", exit: { status: 1 } },
      { id: "killed", provider: providers[2], argv0: "/bin/sha256sum", label: "threads", exit: { signal: 9 } },
    ], complete, undefined],
    ["successful child and complete accounting", records("threads"), [boot, ...complete], undefined],
  ];
  for (const [name, processRecords, agentDiagnostics, error, remoteJobs] of cases) await t.test(name, async () => {
    const record = await runSpanBenchmark({
      root, providers, physicalHosts, rounds: 1, cpus: 1, backend: "wasm", workload: "mix", only: ["span"], warmup: false,
      execution: executionFor(providers),
      work: { command: mixCommand(jobs), expected, output: "out", tier: "base", jobs, remoteJobs,
        inputHashes: { helper: digest("fixture"), scripts: digest("scripts"), tree: digest("inputs") } },
      method: "fixture", clientHost: physicalHosts[0], exporter: { providerId: "a", host: physicalHosts[0] },
      sampleLoad: async () => [], signal: t.signal,
      async run({ env }) {
        for (const { id } of jobs) {
          const dir = join(root, env.FABRIC_SPAN_RUN.slice(spanMount.length + 1), id);
          const out = join(root, env.FABRIC_SPAN_OUTPUT.slice(spanMount.length + 1), id);
          await mkdir(dir);
          await mkdir(out);
          await writeFile(join(dir, "start"), "5.00 5.00\n");
          await writeFile(join(dir, "result"), "7.00 0\n");
          await writeFile(join(out, "proof"), id);
          if (id === "probe") {
            await writeFile(join(dir, "samples"), "count 100\n" + Array.from({ length: 100 }, (_, i) => `${(i + 1) * 50} 0\n`).join(""));
          }
        }
        return { exit: { status: 0 }, records: processRecords, members: [], work: { start: 10, end: 20 }, agentDiagnostics };
      },
    });
    assert.deepEqual(record.runs[0].errors, error ? [error] : []);
    assert.deepEqual(record.runs[0].records, processRecords);
    assert.deepEqual(record.runs[0].agentDiagnostics, agentDiagnostics);
    const summary = record.summary.find(({ arm }) => arm === "span");
    assert.equal(summary.medianMs, error ? null : 10);
    if (!error) {
      const threads = record.runs[0].jobs.find(job => job.id === "threads");
      assert.deepEqual(threads.routed, processRecords.map(record => record.id));
      assert.deepEqual(threads.providers, remoteJobs ? [providers[1]] : providers.slice(0, 2));
      assert.deepEqual(summary.jobs.find(job => job.id === "threads").placements, remoteJobs ? { b: 1 } : { a: 1, b: 1 });
    }
  });
});

test("real mix jobs keep browser sockets and Node caches private and remove them on shell exit", async t => {
  const root = await mkdtemp(join(tmpdir(), "mix-private-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const member = join(root, "member");
  const guest = join(root, "guest");
  const shared = join(root, "shared");
  await mkdir(guest);
  await mkdir(shared);
  await writeFile(join(root, "test-files.txt"), "test.js\n");
  const seen = new Set();
  for (const base of [guest, member]) {
    if (base === member) await mkdir(member);
    for (const job of ["browser", "project-test"]) {
      const body = realScripts[job].body.replaceAll("/tmp", guest).replaceAll("/span-local", member)
        .replaceAll("/opt/span/test-files.txt", join(root, "test-files.txt"));
      for (const status of [0, 1]) {
        const script = `set -e
node() {
  printf '%s\\n' "$TMPDIR" > "$out/used"
  test -d "$TMPDIR" || exit 99
  touch "$TMPDIR/cache"
  return ${status}
}
${body}`;
        const run = exec("/bin/sh", ["-c", script], {
          env: { ...process.env, TMPDIR: shared, scratch: shared, out: shared },
        });
        if (status) await assert.rejects(run, e => e.code === 1);
        else await run;
        const used = (await readFile(join(shared, "used"), "utf8")).trim();
        assert.equal(dirname(used), base);
        assert.ok(!seen.has(used));
        seen.add(used);
        assert.deepEqual(await readdir(base), []);
      }
    }
  }
});

test("both persistent commands must place the requested mix job, including after resume", async t => {
  const root = await mkdtemp(join(tmpdir(), "mix-remote-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const providers = ["a", "b"].map(id => ({ id, name: id }));
  const physicalHosts = providers.map(({ id }) => hostIdentity(id));
  const jobs = mixJobs.filter(job => job.id === "threads");
  const active = { provider: providers[1], label: "threads", argv0: mixJobCommand("threads")[0], exit: { status: 0 } };
  const child = { ...active, argv0: "/bin/tool" };
  const commands = [];
  let steady = child;
  const options = {
    root, providers, physicalHosts, rounds: 1, cpus: 1, backend: "wasm", workload: "mix", matchedControls: true,
    only: ["persistent-span"], warmup: false, execution: executionFor(providers),
    work: { command: mixCommand(jobs), expected: new Map([["threads/proof", digest("done")]]), output: "out",
      tier: "base", jobs, remoteJobs: ["threads"] },
    method: "fixture", clientHost: physicalHosts[0], exporter: { providerId: "a", host: physicalHosts[0] },
    sampleLoad: async () => [], signal: t.signal,
    async run({ command, env, repeat }) {
      commands.push(command);
      for (const run of [env, repeat.env]) {
        const directory = join(root, run.FABRIC_SPAN_RUN.slice(spanMount.length + 1), "threads");
        const output = join(root, run.FABRIC_SPAN_OUTPUT.slice(spanMount.length + 1), "threads");
        await mkdir(directory);
        await mkdir(output);
        await writeFile(join(directory, "start"), "1.00 1.00\n");
        await writeFile(join(directory, "result"), "2.00 0\n");
        await writeFile(join(output, "proof"), "done");
      }
      return { exit: { status: 0 }, records: [active], work: { start: 0, end: 1 },
        members: providers.map(provider => ({ provider, onlineCpus: 1 })),
        agentDiagnostics: providers.flatMap((provider, i) => [memberAccounting(provider), { provider,
          text: `fabric-span: boot-id=0000000${i + 1}-0000-0000-0000-000000000000` }]),
        lifecycle: { openMs: 1, firstMs: 1, steadyMs: 1, closeMs: 1, steady: { exit: { status: 0 }, records: [steady] } } };
    },
  };
  const failed = await runSpanBenchmark(options);
  assert.deepEqual(failed.runs[0].errors, ["Steady: Expected remote mix job: threads"]);
  steady = active;
  const saved = await runSpanBenchmark(options);
  assert.deepEqual(saved.runs[0].errors, []);
  assert.deepEqual(saved.plan.remotePlacement, { jobs: ["threads"], providers: ["b"] });
  assert.notDeepEqual(commands.at(-1), options.work.command);
  const previous = { ...saved, alone: [] };
  await runSpanBenchmark({ ...options, previous });
  assert.equal(commands.length, 2);
  for (const phase of ["first", "steady"]) {
    const changed = structuredClone(previous);
    const command = phase === "first" ? changed.runs[0] : changed.runs[0].reuse.steady;
    command.records = [child];
    const fresh = await runSpanBenchmark({ ...options, previous: changed });
    assert.deepEqual(fresh.runs[0].reuse.steady.records, [active]);
    assert.deepEqual(fresh.runs[0].records, [active]);
  }
  assert.equal(commands.length, 4);
  await assert.rejects(runSpanBenchmark({ ...options, previous, work: { ...options.work, remoteJobs: [] } }), /Cannot resume/);
});

test("mix placement requests follow only the named job into its launcher", async t => {
  const root = await mkdtemp(join(tmpdir(), "mix-placement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const jobs = mixJobs.filter(job => ["build", "threads", "large"].includes(job.id));
  for (const { id } of jobs) await writeFile(join(root, id), `#!/bin/sh
printf '%s' "\${FABRIC_SPAN:-auto}" > "$FABRIC_SPAN_RUN/$FABRIC_SPAN_MIX_JOB.request"
`, { mode: 0o755 });
  for (const remote of [[], ["build", "threads"]]) {
    const [shell, flag, script, ...args] = mixCommand(jobs, remote);
    await exec(shell, [flag, script.replaceAll(`${spanMount}/mix-input/`, "$FABRIC_SPAN_RUN/"), ...args], {
      env: { ...process.env, FABRIC_SPAN_RUN: root, FABRIC_SPAN: "remote" },
    });
    const requests = await Promise.all(jobs.map(({ id }) => readFile(join(root, id + ".request"), "utf8")));
    assert.deepEqual(requests, remote.length ? ["remote", "remote", "auto"] : ["auto", "local", "auto"]);
  }
});

test("mixed Span signals the concurrent probe only after the other jobs exit, also on failure", { timeout: 10_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "test-span-probe-launch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "build"), `#!/bin/sh
set -e
: "\${FABRIC_SPAN_PROBE_STOP:?missing stop marker path}"
while [ ! -e "$FABRIC_SPAN_RUN/probe-started" ]; do
  [ -d "$FABRIC_SPAN_RUN" ] || exit 1
  sleep .01
done
[ ! -e "$FABRIC_SPAN_PROBE_STOP" ]
: > "$FABRIC_SPAN_RUN/build-stopped"
exit 7
`, { mode: 0o755 });
  await writeFile(join(root, "probe"), `#!/bin/sh
set -e
: "\${FABRIC_SPAN_PROBE_STOP:?missing stop marker path}"
: > "$FABRIC_SPAN_RUN/probe-started"
while [ ! -e "$FABRIC_SPAN_PROBE_STOP" ]; do
  [ -d "$FABRIC_SPAN_RUN" ] || exit 1
  sleep .01
done
[ -e "$FABRIC_SPAN_RUN/build-stopped" ]
: > "$FABRIC_SPAN_RUN/probe-stopped"
`, { mode: 0o755 });
  const [shell, flag, launcher, ...args] = mixCommand(mixJobs.filter(job => job.id === "build" || job.id === "probe"));
  const result = exec(shell, [flag, launcher.replaceAll(`${spanMount}/mix-input/`, "$FABRIC_SPAN_RUN/"), ...args], {
    env: { ...process.env, FABRIC_SPAN_RUN: root }, signal: t.signal,
  });
  await assert.rejects(result, error => error.code === 1);
  assert.ok((await readdir(root)).includes("probe-stopped"), "the probe saw the stop marker after the failed worker exited");
});

test("mixed Span distinguishes setup from execution when reporting probe coverage", async t => {
  const root = await mkdtemp(join(tmpdir(), "test-span-probe-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = 1_800_000_000;
  async function observe(id, { setup, start, end }) {
    const directory = join(root, id);
    await mkdir(directory);
    for (const [file, withOffset, text] of [
      ["setup", setup, ""], ["start", start, "2.00 3.00\n"], ["result", end, "10.00 0\n"],
    ]) {
      if (withOffset === null) continue;
      const path = join(directory, file);
      await writeFile(path, text);
      await utimes(path, base + withOffset, base + withOffset);
    }
    if (id === "probe") {
      await writeFile(join(directory, "samples"),
        "count 140\n" + Array.from({ length: 140 }, (_, i) => `${(i + 1) * 50} 10000\n`).join(""));
    }
    return { id, ...await readMixObservation(root, id, "base", true) };
  }
  const probe = await observe("probe", { setup: 5, start: 5, end: 12 });
  assert.equal(probe.probe.mode, "until-workload-exit");
  assert.equal(probe.probe.deadlineWindowMs, 7000);
  assert.equal(probe.probe.observedDeadlines, 140);
  assert.equal(probe.probe.sampleCount, 140);
  assert.equal((await readMixObservation(root, "probe", "base", false)).probe, null, "a fixed batch window cannot claim extended coverage");
  const build = await observe("build", { setup: 1, start: 10, end: 12 });
  const packageJob = await observe("package", { setup: 0, start: 1, end: 3 });
  const incomplete = await observe("large", { setup: 0, start: 10, end: null });
  assert.deepEqual(mixProbeOverlap([probe, build, packageJob, incomplete]), [
    { id: "build", setupMs: 5000, workMs: 2000 },
    { id: "package", setupMs: 0, workMs: 0 },
    { id: "large", setupMs: 5000, workMs: null },
  ]);
  assert.deepEqual(mixProbeOverlap([build]), [{ id: "build", setupMs: null, workMs: null }]);
});

test("a span benchmark writes each run as it ends, and a rerun with the same plan measures only the missing runs, chosen arms first", async t => {
  const root = await mkdtemp(join(tmpdir(), "test-span-resume-"));
  const out = await mkdtemp(join(tmpdir(), "test-span-records-"));
  t.after(() => Promise.all([root, out].map(dir => rm(dir, { recursive: true, force: true }))));
  const providers = [{ id: "a", name: "alpha" }, { id: "b", name: "beta" }];
  const host = id => ({ id, hardwareModel: "fixture", cores: 10, platform: "linux", architecture: "arm64" });
  const expected = parseSpanManifest(JSON.stringify({ "a.txt": digest("a") }));
  const configuration = {
    workload: "command", backend: "wasm", cpus: 5, providers, rounds: 2, warmup: false,
    work: { expected, command: ["/bin/build"], output: "output" },
    physicalHosts: [host("A"), host("B")], exporter: { providerId: "a", host: host("A") }, clientHost: host("A"),
    execution: executionFor(providers),
  };
  const plan = spanPlan(configuration);
  const arms = [];
  async function session(maxRuns, only) {
    const opened = await openSpanRecord(out, plan);
    const written = [];
    const record = await runSpanBenchmark({
      ...configuration, root, maxRuns, ...(only && { only }),
      ...(opened.previous && { previous: opened.previous }),
      method: "fabric bench span --no-warmup",
      sampleLoad: async () => [{ hostId: "A", loadAverage: [1, 2, 3] }],
      signal: t.signal,
      async run({ providers: members, env, supervise }) {
        arms.push(supervise ? "span" : members.length);
        await writeFile(join(root, env.FABRIC_SPAN_OUTPUT.slice(spanMount.length + 1), "a.txt"), "a");
        return { exit: { status: 0 }, work: { start: 0, end: 1 }, agentDiagnostics: [],
          records: supervise ? [{ provider: members[1], id: "r", exit: { status: 0 } }] : [],
          members: members.map(provider => ({ provider, backend: { kind: "wasm", wasmKernel: "a".repeat(64) }, processes: 1 })) };
      },
      async onRun(record) {
        written.push(membershipWire.document(await readFile(await opened.write(record))).runs.length);
      },
    });
    return { record, written, path: opened.path() };
  }

  const first = await session(3, ["span", "one"]);
  assert.equal(first.record.summary[2].speedupOverOne, null, "the second reference round is missing");
  assert.deepEqual(first.written, [1, 2, 3], "the record on disk grows after every run");
  assert.deepEqual([first.record.complete, first.record.remaining], [false, 3]);
  assert.match(formatSpanReport(first.record), /3 planned runs remain/);
  const second = await session(undefined);
  assert.equal(second.record.summary[2].speedupOverOne, 1, "both rounds have verified reference and Span work");
  assert.equal(second.path, first.path, "the rerun continues the same file");
  assert.deepEqual(second.written, [4, 5, 6]);
  assert.equal(arms.length, 6, "no run was measured twice");
  assert.deepEqual(first.record.runs.map(run => `${run.round} ${run.arm}`), ["1 span", "2 span", "1 one"], "--only takes its arms first, in its order");
  assert.deepEqual(second.record.runs.map(run => `${run.round} ${run.arm}`),
    ["1 span", "2 span", "1 one", "1 wide", "2 one", "2 wide"]);
  assert.equal(second.record.startedAt, first.record.startedAt);
  assert.deepEqual([second.record.complete, second.record.remaining], [true, 0]);
  assert.match(second.record.method[1], /^No warm-up/);
  const completed = await openSpanRecord(out, plan);
  assert.equal(completed.complete, true);
  assert.equal(completed.exitStatus, 0);
  await assert.rejects(session(1, ["batch"]), /Unknown arm batch\. This benchmark has one, wide, span\./);
  assert.equal((await openSpanRecord(out, { ...plan, rounds: 3 })).previous, undefined, "another plan starts its own record");
  assert.deepEqual((await readdir(out)).filter(name => name.endsWith(".json")).length, 1);
});

test("mixed Span persists slowdown ratios when solo baselines arrive after the measured arm", async t => {
  const root = await mkdtemp(join(tmpdir(), "test-span-late-baseline-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const providers = ["alpha", "beta"].map(id => ({ id, name: id }));
  const physicalHosts = ["A", "B"].map(hostIdentity);
  const jobs = mixJobs.filter(({ id }) => id === "build" || id === "threads");
  const expected = new Map(jobs.map(({ id }) => [`${id}/proof`, digest(id)]));
  const configuration = {
    root, providers, physicalHosts, rounds: 1, cpus: 5, backend: "wasm", workload: "mix",
    execution: executionFor(providers),
    work: { command: ["/bin/together"], expected, output: "out", tier: "base", jobs,
      inputHashes: { helper: digest("fixture"), scripts: digest("scripts"), tree: digest("inputs"), package: digest("package") } },
    method: "fixture",
    exporter: { providerId: "alpha", host: physicalHosts[0] }, clientHost: physicalHosts[0],
    sampleLoad: async () => [],
    signal: t.signal,
    async run({ command, providers: members, env, supervise }) {
      const solo = jobs.find(({ id }) => command[0] === `${spanMount}/mix-input/${id}`);
      const failed = solo?.id === "build";
      for (const { id } of solo ? [solo] : jobs) {
        const dir = join(root, env.FABRIC_SPAN_RUN.slice(spanMount.length + 1), id);
        const out = join(root, env.FABRIC_SPAN_OUTPUT.slice(spanMount.length + 1), id);
        await mkdir(dir);
        await mkdir(out);
        await writeFile(join(dir, "start"), "5.00 5.00\n");
        await writeFile(join(dir, "result"), `${solo ? "6.00" : "7.00"} ${failed ? 1 : 0}\n`);
        await writeFile(join(out, "proof"), id);
      }
      return { exit: { status: failed ? 1 : 0 }, work: { start: 10, end: 20 },
        records: supervise ? [{ id: "remote", provider: members[1], argv0: `${spanMount}/mix-input/threads`,
          label: "threads", exit: { status: 0 } }] : [],
        agentDiagnostics: members.map(memberAccounting),
        members: members.map(provider => ({ provider, backend: { kind: "wasm", wasmKernel: "a".repeat(64) }, processes: 1 })) };
    },
  };
  async function session(directory, only, snapshots) {
    const opened = await openSpanRecord(directory, spanPlan({ ...configuration, tier: "base", warmup: true }));
    const record = await runSpanBenchmark({ ...configuration, only, previous: opened.previous, async onRun(progress) {
      const file = await opened.write(progress);
      snapshots.push(membershipWire.document(await readFile(file)));
    } });
    return record;
  }
  const ratios = record => [...record.warmup, ...record.runs].map(run => run.jobs.map(({ id, slowdown }) => [id, slowdown]));
  const summary = record => record.summary.find(({ arm }) => arm === "span").jobs
    .map(({ id, aloneMs, medianMs, medianSlowdown }) => [id, aloneMs, medianMs, medianSlowdown]);
  const oneSession = [], splitSessions = [];
  const together = await session(join(root, "single"), ["span", "alone"], oneSession);
  const first = await session(join(root, "split"), ["span"], splitSessions);
  assert.deepEqual(ratios(first), [jobs.map(({ id }) => [id, null]), jobs.map(({ id }) => [id, null])]);
  const resumed = await session(join(root, "split"), ["alone"], splitSessions);
  const aloneFirst = await session(join(root, "reference"), ["alone", "span"], []);
  assert.deepEqual(ratios(resumed), [jobs.map(({ id }) => [id, id === "threads" ? 2 : null]), jobs.map(({ id }) => [id, id === "threads" ? 2 : null])]);
  assert.deepEqual(summary(resumed), jobs.map(({ id }) => id === "threads" ? [id, 1000, 2000, 2] : [id, null, 2000, null]));
  for (const record of [together, aloneFirst, oneSession.at(-1), splitSessions.at(-1)]) {
    assert.deepEqual(ratios(record), ratios(resumed));
    assert.deepEqual(summary(record), summary(resumed));
  }
  assert.deepEqual(ratios(first), ratios(splitSessions[1]), "resume does not mutate the original progress");
});

test("matched Span controls pair budgets and prove first and steady workloads in the same session", async t => {
  const root = await mkdtemp(join(tmpdir(), "test-span-matched-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const providers = ["a", "b"].map(id => ({ id, name: id }));
  const physicalHosts = ["A", "B"].map(hostIdentity);
  const options = {
    root, providers, physicalHosts, rounds: 2, cpus: 2, backend: "wasm", workload: "command",
    execution: executionFor(providers), warmup: false, matchedControls: true,
    work: { command: ["/bin/sh"], expected: new Map([["proof", digest("hello")]]), output: "steady" },
    method: "fixture", clientHost: physicalHosts[0], exporter: { providerId: "a", host: physicalHosts[0] },
    sampleLoad: async () => [{ hostId: "A", loadAverage: [1, 2, 3] }], signal: t.signal,
  };
  const observations = [];
  const work = env => join(root, env.FABRIC_SPAN_OUTPUT.slice(spanMount.length + 1));
  async function run({ providers: members, cpus, memoryMiB, supervise, matched, repeat, env }) {
    assert.equal(matched, true);
    observations.push({ memberCount: members.length, cpus, memoryMiB, supervise, repeat: Boolean(repeat) });
    await writeFile(join(work(env), "proof"), "hello");
    if (repeat) {
      assert.equal(dirname(work(repeat.env)), `${dirname(work(env))}-steady`);
      await writeFile(join(work(repeat.env), "proof"), members.length === 1 && cpus === 4 ? "wrong" : "hello");
    }
    const boot = index => `fabric-span: boot-id=0000000${index}-0000-0000-0000-000000000000`;
    const records = members.length > 1 ? [{ provider: members[1], exit: { status: 0 } }] : [];
    return { exit: { status: 0 }, records, work: { start: 20, end: 25 },
      members: members.map(provider => ({ provider, onlineCpus: cpus, backend: { kind: "wasm", wasmKernel: "a".repeat(64) }, processes: 1 })),
      agentDiagnostics: supervise ? members.map((provider, i) => ({ provider, text: boot(i + 1) })) : [],
      ...(supervise && { lifecycle: { openMs: 3, firstMs: 5, closeMs: 2,
        ...(repeat && { steadyMs: 4, steady: { exit: { status: 0 }, records } }) } }),
    };
  }
  const first = await runSpanBenchmark({ ...options, run, maxRuns: 3, only: ["persistent-span", "persistent-wide"] });
  assert.equal(first.plan.matchedControls, true);
  assert.equal(first.runs.length, 3);
  assert.equal(first.remaining, 13);
  assert.deepEqual(first.runs[0].reuse.bootIds.map(({ provider }) => provider.id), ["a", "b"]);
  assert.deepEqual(first.runs[0].reuse.steady.hashes, [{ path: "proof", sha256: digest("hello") }]);
  assert.deepEqual(first.runs[2].errors, ["Steady: SHA-256 mismatch for proof"]);
  const complete = await runSpanBenchmark({ ...options, run, previous: {
    plan: first.plan, startedAt: first.startedAt, kernels: first.kernels, alone: [], warmup: first.warmup, runs: first.runs,
  } });
  assert.equal(complete.complete, true);
  assert.equal(observations.length, 16);
  assert.equal(observations.filter(item => item.repeat).length, 6, "resuming does not rerun completed pairs");
  const steady = complete.runs.find(run => run.arm === "persistent-span");
  for (const arm of ["wide", "supervised-wide", "persistent-wide"]) {
    const { reservation } = complete.runs.find(run => run.arm === arm);
    assert.deepEqual([reservation.cpus, reservation.memoryMiB], [steady.reservation.cpus, steady.reservation.memoryMiB]);
    assert.equal(reservation.members.length, 1);
  }
  const byArm = Object.fromEntries(complete.summary.map(row => [row.arm, row]));
  assert.deepEqual(complete.runs.find(run => run.arm === "persistent-one").reservation,
    { cpus: 2, memoryMiB: 256, members: [{ provider: providers[0], cpus: 2, memoryMiB: 256 }] });
  assert.equal(byArm["persistent-span"].medianSteadyMs, 4);
  assert.equal(byArm["persistent-span"].files, 4);
  assert.equal(byArm["persistent-wide"].medianSteadyMs, null);
  assert.ok(complete.runs.find(run => run.arm === "persistent-wide").errors.includes("Steady: SHA-256 mismatch for proof"));
  assert.deepEqual(complete.comparisons.filter(row => row.reference === "persistent-wide").map(row => row.speedup), [null, null]);
  assert.equal(spanExitStatusFor({ ...complete, alone: [] }), 1);
  assert.deepEqual(await readdir(root), [], "both output trees are removed");
});

test("matched Span comparisons use complete verified cold, first and steady series with their own references", async t => {
  const root = await mkdtemp(join(tmpdir(), "test-span-comparisons-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const out = join(root, "records");
  const providers = ["a", "b"].map(id => ({ id, name: id }));
  const physicalHosts = ["A", "B"].map(hostIdentity);
  const timings = {
    one: [[120, 40, 80]], wide: [[100, 30, 50]],
    supervised: [[100, 24, 56]], "supervised-wide": [[100, 16, 24]], span: [[100, 8, 16]],
    "persistent-one": [[100, 30, 50], [60, 12, 28]], "persistent-wide": [[100, 20, 36], [60, 8, 12]],
    "persistent-span": [[100, 10, 18], [60, 4, 6]],
  };
  const calls = new Map();
  const options = {
    root, providers, physicalHosts, rounds: 2, cpus: 2, backend: "wasm", workload: "command",
    execution: executionFor(providers), matchedControls: true,
    work: { command: ["/bin/sh"], expected: new Map([["proof", digest("output")]]), output: "out" },
    method: "fixture", clientHost: physicalHosts[0], exporter: { providerId: "a", host: physicalHosts[0] },
    sampleLoad: async () => [], signal: t.signal,
    async run({ providers: members, cpus, memoryMiB, supervise, repeat, env }) {
      const size = members.length > 1 ? "span" : cpus === 4 ? "wide" : "one";
      const coldArm = { one: "supervised", wide: "supervised-wide", span: "span" }[size];
      const arm = repeat ? `persistent-${size}` : supervise ? coldArm : size;
      assert.equal(memoryMiB, size === "wide" ? 512 : 256);
      const index = calls.get(arm) ?? 0;
      calls.set(arm, index + 1);
      const [first, steady] = timings[arm];
      const proof = env => writeFile(join(root, env.FABRIC_SPAN_OUTPUT.slice(spanMount.length + 1), "proof"), "output");
      await proof(env);
      if (repeat) await proof(repeat.env);
      const records = members.slice(1).map(provider => ({ provider, exit: { status: 0 } }));
      return { exit: { status: 0 }, records, work: { start: 0, end: first[index] },
        members: members.map(provider => ({ provider, onlineCpus: cpus })),
        agentDiagnostics: members.map((provider, i) => ({ provider,
          text: `fabric-span: boot-id=0000000${i + 1}-0000-0000-0000-000000000000` })),
        ...(supervise && { lifecycle: { openMs: 3, firstMs: first[index], closeMs: 2,
          ...(repeat && { steadyMs: steady[index], steady: { exit: { status: 0 }, records } }) } }),
      };
    },
  };
  const initial = await runSpanBenchmark({ ...options, only: ["persistent-span", "persistent-one"], maxRuns: 5 });
  const initialSteady = initial.comparisons.find(row => row.reference === "persistent-one" && row.phase === "steady");
  assert.deepEqual(initialSteady, { reference: "persistent-one", arm: "persistent-span", phase: "steady",
    referenceMs: null, measuredMs: 5, speedup: null });
  await (await openSpanRecord(out, initial.plan)).write(initial);
  const { previous } = await openSpanRecord(out, initial.plan);
  const complete = await runSpanBenchmark({ ...options, previous });
  assert.equal(complete.complete, true);
  assert.deepEqual([...calls.values()], Array(8).fill(3), "resume fills only the missing measurements and warm-ups");
  assert.deepEqual(complete.comparisons.map(row => [row.reference, row.arm, row.phase, row.referenceMs, row.measuredMs, row.speedup]), [
    ["supervised", "span", "cold", 40, 12, 40 / 12],
    ["supervised-wide", "span", "cold", 20, 12, 20 / 12],
    ["persistent-one", "persistent-span", "first", 40, 14, 40 / 14],
    ["persistent-wide", "persistent-span", "first", 28, 14, 2],
    ["persistent-one", "persistent-span", "steady", 20, 5, 4],
    ["persistent-wide", "persistent-span", "steady", 10, 5, 2],
  ]);
  assert.equal(complete.summary.find(row => row.arm === "persistent-span").speedupOverOne, null);
  const report = formatSpanReport(complete);
  assert.doesNotMatch(report, /4\.29x over one \(ordinary guest first command\)/);
  assert.match(report, /cold supervised vs span · span has 2x aggregate CPU and RAM · 40\.00 ms vs 12\.00 ms · 3\.33x speedup/);
  assert.match(report, /steady persistent-wide vs persistent-span · equal aggregate CPU and RAM · 10\.00 ms vs 5\.00 ms · 2\.00x speedup/);

  const progress = { ...complete, alone: [] };
  const changeSpan = (runs, round, change) => runs.map(run => run.arm === "persistent-span" && run.round === round ? change(run) : run);
  for (const [name, changed] of [
    ["wrong round ID", { runs: changeSpan(progress.runs, 2, run => ({ ...run, round: 3 })) }],
    ["duplicate round ID", { runs: changeSpan(progress.runs, 2, run => ({ ...run, round: 1 })) }],
    ["failed warm-up", { warmup: changeSpan(progress.warmup, 0, run => ({ ...run, errors: ["failed"] })) }],
    ["missing warm-up", { warmup: progress.warmup.filter(run => run.arm !== "persistent-span") }],
    ["zero first time", { runs: changeSpan(progress.runs, 2, run => ({ ...run, reuse: { ...run.reuse, firstMs: 0 } })) }],
    ["nonfinite steady time", { runs: changeSpan(progress.runs, 2, run => ({ ...run, reuse: { ...run.reuse, steadyMs: Infinity } })) }],
    ["missing first hash", { runs: changeSpan(progress.runs, 2, run => ({ ...run, hashes: [] })) }],
    ["missing first placement", { runs: changeSpan(progress.runs, 2, run => ({ ...run, records: [] })) }],
    ["missing steady hash", { runs: changeSpan(progress.runs, 2, run => ({ ...run,
      reuse: { ...run.reuse, steady: { ...run.reuse.steady, hashes: [] } } })) }],
    ["missing steady placement", { runs: changeSpan(progress.runs, 2, run => ({ ...run,
      reuse: { ...run.reuse, steady: { ...run.reuse.steady, records: [] } } })) }],
  ]) {
    const incomplete = await runSpanBenchmark({ ...options, previous: { ...progress, ...changed }, maxRuns: 0 });
    assert.deepEqual(incomplete.comparisons.filter(row => row.arm === "persistent-span").map(row => row.speedup),
      [null, null, null, null], name);
    assert.deepEqual(incomplete.comparisons.filter(row => row.arm === "span"), complete.comparisons.slice(0, 2), name);
  }
});

test("resume rejects and remeasures matched runs without required evidence", async t => {
  const root = await mkdtemp(join(tmpdir(), "test-span-remeasure-"));
  const out = await mkdtemp(join(tmpdir(), "test-span-remeasure-records-"));
  t.after(() => Promise.all([root, out].map(directory => rm(directory, { recursive: true, force: true }))));
  const providers = ["a", "b"].map(id => ({ id, name: id }));
  const physicalHosts = ["A", "B"].map(hostIdentity);
  const options = {
    root, providers, physicalHosts, rounds: 1, cpus: 2, backend: "wasm", workload: "command",
    execution: executionFor(providers), matchedControls: true,
    work: { command: ["/bin/sh"], expected: new Map([["proof", digest("output")]]), output: "out" },
    method: "fixture", clientHost: physicalHosts[0], exporter: { providerId: "a", host: physicalHosts[0] },
    sampleLoad: async () => [], signal: t.signal,
  };
  const calls = [];
  let changeAttempt = attempt => attempt;
  const adapter = {
    async run({ providers: members, cpus, env, repeat }) {
      calls.push({ providers: members, cpus, repeat: Boolean(repeat) });
      await writeFile(join(root, env.FABRIC_SPAN_OUTPUT.slice(spanMount.length + 1), "proof"), "output");
      if (repeat) await writeFile(join(root, repeat.env.FABRIC_SPAN_OUTPUT.slice(spanMount.length + 1), "proof"), "output");
      const records = members.slice(1).map(provider => ({ provider, exit: { status: 0 } }));
      return changeAttempt({ exit: { status: 0 }, records, work: { start: 0, end: 10 },
        members: members.map(provider => ({ provider, onlineCpus: cpus })),
        agentDiagnostics: members.map((provider, i) => ({ provider,
          text: `fabric-span: boot-id=0000000${i + 1}-0000-0000-0000-000000000000` })),
        lifecycle: { openMs: 3, firstMs: 10, closeMs: 2,
          ...(repeat && { steadyMs: 4, steady: { exit: { status: 0 }, records } }) } });
    },
  };
  const valid = await runSpanBenchmark({ ...options, ...adapter });
  assert.equal(valid.complete, true);
  await (await openSpanRecord(out, valid.plan)).write(valid);
  const validOpened = await openSpanRecord(out, valid.plan);
  assert.equal(validOpened.complete, true);
  const withReuse = (run, update) => ({ ...run, reuse: { ...run.reuse, ...update } });
  const withMember = (run, update) => {
    const [origin, peer] = run.reservation.members;
    return { ...run, reservation: { ...run.reservation, members: [origin, { ...peer, ...update }] } };
  };
  const evidenceCases = [
    ["missing boot evidence", run => ({ ...run, reuse: { ...run.reuse, bootIds: [] } })],
    ["changed boot evidence", run => ({ ...run, agentDiagnostics: [] })],
    ["null diagnostic", run => ({ ...run, agentDiagnostics: [null, ...run.agentDiagnostics.slice(1)] })],
    ["diagnostic without provider", run => ({ ...run,
      agentDiagnostics: [{ text: run.agentDiagnostics[0].text }, ...run.agentDiagnostics.slice(1)] })],
    ["wrong aggregate budget", run => ({ ...run, reservation: { ...run.reservation, cpus: 99 } })],
    ["wrong memory budget", run => ({ ...run, reservation: { ...run.reservation,
      memoryMiB: run.reservation.members.length * 99, members: run.reservation.members.map(member => ({ ...member, memoryMiB: 99 })) } })],
    ["wrong peer CPU reservation", run => withMember(run, { cpus: 1 })],
    ["wrong peer memory reservation", run => withMember(run, { memoryMiB: 99 })],
    ["wrong online CPU count", run => ({ ...run, memberReceipts: [
      run.memberReceipts[0], { ...run.memberReceipts[1], onlineCpus: 1 },
    ] })],
    ["missing member", run => ({ ...run, memberReceipts: run.memberReceipts.slice(1) })],
    ["malformed member", run => ({ ...run, reservation: { ...run.reservation, members: [null, ...run.reservation.members.slice(1)] } })],
    ["missing close", run => ({ ...run, reuse: { ...run.reuse, closeMs: undefined } })],
    ["first time differs from work time", run => withReuse(run, { firstMs: run.workMs + 1 })],
    ["duplicate boot mapping", run => {
      const [first] = run.reuse.bootIds;
      return { ...run, reuse: { ...run.reuse, bootIds: [{ ...first }, { ...first }] } };
    }],
    ["foreign member substitution", run => ({
      ...run,
      reservation: { ...run.reservation, members: run.reservation.members.map((member, index) => index === 1 ? { ...member, provider: { id: "foreign", name: "foreign" } } : member) },
      memberReceipts: run.memberReceipts.map((member, index) => index === 1 ? { ...member, provider: { id: "foreign", name: "foreign" } } : member),
      reuse: { ...run.reuse, bootIds: run.reuse.bootIds.map((item, index) => index === 1 ? { ...item, provider: { id: "foreign", name: "foreign" } } : item) },
    })],
    ["missing steady evidence", run => ({ ...run, reuse: { ...run.reuse, steady: undefined } })],
    ["failed steady exit", run => withReuse(run, { steady: { ...run.reuse.steady, exit: { status: 1 } } })],
    ["missing steady time", run => withReuse(run, { steadyMs: undefined })],
    ["zero steady time", run => withReuse(run, { steadyMs: 0 })],
    ["invalid steady time", run => withReuse(run, { steadyMs: "4" })],
    ["empty steady evidence", run => withReuse(run, { steady: {} }), "warmup"],
  ];
  const isSpanPair = run => run.arm === "persistent-span";
  for (const [name, mutate, phase = "runs"] of evidenceCases) await t.test(name, async () => {
    calls.length = 0;
    const badRecord = { ...valid, [phase]: valid[phase].map(run => isSpanPair(run) ? mutate(run) : run) };
    const badOut = await mkdtemp(join(out, "bad-"));
    await (await openSpanRecord(badOut, valid.plan)).write(badRecord);
    const opened = await openSpanRecord(badOut, valid.plan);
    assert.equal(opened.complete, false);
    assert.equal(opened.previous[phase].some(isSpanPair), false);
    const remeasured = await runSpanBenchmark({ ...options, ...adapter, previous: opened.previous });
    assert.deepEqual(calls, [{ providers, cpus: 2, repeat: true }]);
    assert.equal(remeasured.complete, true);
    const replacement = remeasured[phase].filter(isSpanPair);
    assert.equal(replacement.length, 1);
    assert.deepEqual(replacement[0].errors, []);
    assert.equal(replacement[0].workMs, 10);
  });
  calls.length = 0;
  const reused = await runSpanBenchmark({ ...options, ...adapter, previous: validOpened.previous });
  assert.equal(calls.length, 0, "valid evidence is not remeasured");
  assert.equal(reused.complete, true);

  await t.test("in-memory progress also remeasures a missing receipt", async () => {
    const runs = valid.runs.map(run => isSpanPair(run) ? { ...run, memberReceipts: [] } : run);
    const result = await runSpanBenchmark({ ...options, ...adapter, previous: { ...validOpened.previous, runs } });
    assert.deepEqual(calls, [{ providers, cpus: 2, repeat: true }]);
    assert.equal(result.runs.find(isSpanPair).memberReceipts.length, 2);
  });

  const bootError = "Matched Span arm did not prove a distinct boot for each member";
  for (const [name, mutate, error] of [
    ["two boot IDs from one provider", attempt => ({ ...attempt,
      agentDiagnostics: attempt.agentDiagnostics.map(item => ({ ...item, provider: providers[0] })) }), bootError],
    ["one boot ID shared by two providers", attempt => ({ ...attempt,
      agentDiagnostics: attempt.agentDiagnostics.map(item => ({ ...item, text: attempt.agentDiagnostics[0].text })) }), bootError],
    ["duplicate receipt", attempt => ({ ...attempt, members: [...attempt.members, attempt.members[1]] }),
      "b did not report 2 online vCPUs"],
    ["unexpected receipt", attempt => ({ ...attempt, members: [...attempt.members,
      { provider: { id: "other", name: "other" }, onlineCpus: 2 }] }), "Unexpected matched Span member receipt"],
    ["missing steady time", attempt => ({ ...attempt, lifecycle: { ...attempt.lifecycle, steadyMs: undefined } }),
      "Invalid matched Span lifecycle timings"],
  ]) await t.test(`live run reports ${name}`, async () => {
    changeAttempt = mutate;
    const measured = await runSpanBenchmark({ ...options, ...adapter, only: ["persistent-span"], maxRuns: 1 });
    assert.deepEqual(measured.warmup[0].errors, [error]);
  });
});

test("distributed Span phases count only successful exits on selected remote members", async t => {
  const root = await mkdtemp(join(tmpdir(), "test-span-remote-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const providers = ["a", "b"].map(id => ({ id, name: id }));
  const physicalHosts = providers.map(({ id }) => hostIdentity(id));
  const success = { provider: providers[1], exit: { status: 0 } };
  const cases = [
    ["nonzero exit", { ...success, exit: { status: 1 } }],
    ["signal exit", { ...success, exit: { signal: 9 } }],
    ["errored exit", { ...success, exit: { error: "refused" } }],
    ["foreign provider", { ...success, provider: { ...providers[1], id: "foreign" } }],
    ["selected provider", success],
  ];
  for (const [name, placed] of cases) await t.test(name, async () => {
    const record = await runSpanBenchmark({
      root, providers, physicalHosts, rounds: 1, cpus: 1, backend: "wasm", workload: "command",
      execution: executionFor(providers), warmup: false, matchedControls: true, only: ["span", "persistent-span"],
      work: { command: ["/bin/sh"], expected: new Map([["proof", digest("output")]]), output: "out" },
      method: "fixture", clientHost: physicalHosts[0], exporter: { providerId: "a", host: physicalHosts[0] },
      sampleLoad: async () => [], signal: t.signal,
      async run({ env, repeat }) {
        const proofPath = env => join(root, env.FABRIC_SPAN_OUTPUT.slice(spanMount.length + 1), "proof");
        await writeFile(proofPath(env), "output");
        if (repeat) await writeFile(proofPath(repeat.env), "output");
        const records = [{ provider: providers[0], exit: { status: 0 } }, placed];
        return { exit: { status: 0 }, work: { start: 0, end: 5 }, records: repeat ? [success] : records,
          members: providers.map(provider => ({ provider, onlineCpus: 1 })),
          agentDiagnostics: providers.map((provider, i) => ({ provider,
            text: `fabric-span: boot-id=0000000${i + 1}-0000-0000-0000-000000000000` })),
          lifecycle: { openMs: 3, firstMs: 5, closeMs: 2,
            ...(repeat && { steadyMs: 4, steady: { exit: { status: 0 }, records } }) } };
      },
    });
    const valid = placed === success;
    assert.deepEqual(record.runs.map(({ errors }) => errors), valid ? [[], []] : [
      ["Expected successful work on every remote physical host"], ["Steady: Expected successful steady work on every remote physical host"],
    ]);
    const byArm = Object.fromEntries(record.summary.map(row => [row.arm, row]));
    assert.equal(byArm.span.medianMs, valid ? 5 : null);
    assert.equal(byArm["persistent-span"].medianMs, valid ? 5 : null);
    assert.equal(byArm["persistent-span"].medianSteadyMs, valid ? 4 : null);
  });
});

test("Span medians require actual placement on a different physical host", async t => {
  const root = await mkdtemp(join(tmpdir(), "test-span-physical-placement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cases = [
    { name: "two providers on one host", hosts: ["A", "A"], first: [1], steady: [1], coldPass: false, pairPass: false },
    { name: "a distinct host is selected but idle", hosts: ["A", "A", "B"], first: [1], steady: [1], coldPass: false, pairPass: false },
    { name: "only the first command crosses hosts", hosts: ["A", "A", "B"], first: [2], steady: [1], coldPass: true, pairPass: false },
    { name: "only the steady command crosses hosts", hosts: ["A", "A", "B"], first: [1], steady: [2], coldPass: false, pairPass: false },
    { name: "both commands cross hosts with an alias selected", hosts: ["A", "A", "B"], first: [2], steady: [2], coldPass: true, pairPass: true },
    { name: "third machine idle on first command", hosts: ["A", "B", "C"], first: [1], steady: [1, 2], coldPass: false, pairPass: false },
    { name: "third machine idle on repeat", hosts: ["A", "B", "C"], first: [1, 2], steady: [1], coldPass: true, pairPass: false },
    { name: "both peers work on both commands", hosts: ["A", "B", "C"], first: [1, 2], steady: [2, 1], coldPass: true, pairPass: true },
    { name: "two distinct hosts", hosts: ["A", "B"], first: [1], steady: [1], coldPass: true, pairPass: true },
  ];
  for (const { name, hosts, first, steady, coldPass, pairPass } of cases) await t.test(name, async () => {
    const providers = hosts.map((_, index) => ({ id: String(index), name: `provider-${index}` }));
    const physicalHosts = hosts.map(hostIdentity);
    const options = {
      root, providers, physicalHosts, rounds: 1, cpus: 1, backend: "wasm", workload: "command",
      execution: executionFor(providers), warmup: false, matchedControls: true,
      work: { command: ["/bin/sh"], expected: new Map([["proof", digest("output")]]), output: "out" },
      method: "fixture", clientHost: hostIdentity("C"), exporter: { providerId: "exporter", host: hostIdentity("C") },
      sampleLoad: async () => [], signal: t.signal,
      async run({ env, providers: members, repeat }) {
        const proofPath = env => join(root, env.FABRIC_SPAN_OUTPUT.slice(spanMount.length + 1), "proof");
        await writeFile(proofPath(env), "output");
        if (repeat) await writeFile(proofPath(repeat.env), "output");
        const placement = indices => indices.map(index => ({ provider: providers[index], exit: { status: 0 } }));
        return { exit: { status: 0 }, work: { start: 0, end: 5 }, records: members.length > 1 ? placement(first) : [],
          members: members.map(provider => ({ provider, onlineCpus: 1 })),
          agentDiagnostics: members.map((provider, i) => ({ provider,
            text: `fabric-span: boot-id=0000000${i + 1}-0000-0000-0000-000000000000` })),
          lifecycle: { openMs: 3, firstMs: 5, closeMs: 2,
            ...(repeat && { steadyMs: 4, steady: { exit: { status: 0 }, records: placement(steady) } }) } };
      },
    };
    const initial = await runSpanBenchmark({ ...options, only: ["span", "persistent-span"] });
    assert.equal(initial.summary.find(row => row.arm === "span").medianMs, coldPass ? 5 : null);
    const persistent = initial.runs.find(run => run.arm === "persistent-span");
    assert.deepEqual(persistent.records.map(({ provider }) => provider.id), first.map(i => providers[i].id));
    assert.deepEqual(persistent.reuse.steady.records.map(({ provider }) => provider.id), steady.map(i => providers[i].id));
    if (coldPass) assert.equal(persistent.reuse.steady.errors.length, pairPass ? 0 : 1);

    const out = await mkdtemp(join(root, "record-"));
    await (await openSpanRecord(out, initial.plan)).write(initial);
    const opened = await openSpanRecord(out, initial.plan);
    assert.equal(opened.exitStatus, pairPass ? 0 : 1);
    const resumed = await runSpanBenchmark({ ...options, only: ["span", "persistent-span", "one"], previous: opened.previous,
      run(request) {
        assert.equal(request.providers.length, 1, "only the reference arm is missing");
        return options.run(request);
      } });
    const byArm = Object.fromEntries(resumed.summary.map(row => [row.arm, row]));
    assert.equal(byArm.span.speedupOverOne, null);
    assert.equal(byArm["persistent-span"].speedupOverOne, null);
    assert.equal(byArm["persistent-span"].medianSteadyMs, pairPass ? 4 : null);
  });
});

test("Span preflights the reservations of only the selected missing steps", async t => {
  const root = await mkdtemp(join(tmpdir(), "test-span-preflight-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const providers = ["a", "b"].map(id => ({ id, name: id }));
  const physicalHosts = ["A", "B"].map(hostIdentity);
  const execution = executionFor(providers);
  for (const { limits } of execution.providers) Object.assign(limits, { cores: 5, maxGuestMemoryMiB: 256 });
  const calls = [];
  const options = {
    root, providers, physicalHosts, rounds: 1, cpus: 5, backend: "wasm", workload: "command",
    execution, warmup: false, matchedControls: true,
    work: { command: ["/bin/sh"], expected: new Map(), output: "out" },
    method: "fixture", clientHost: physicalHosts[0], exporter: { providerId: "a", host: physicalHosts[0] },
    sampleLoad: async () => [], signal: t.signal,
    async run({ providers, cpus, memoryMiB, repeat }) {
      calls.push([providers.map(({ id }) => id), cpus, memoryMiB, Boolean(repeat)]);
      const records = providers.slice(1).map(provider => ({ provider, exit: { status: 0 } }));
      return {
        exit: { status: 0 }, records,
        members: providers.map(provider => ({ provider, onlineCpus: cpus })),
        agentDiagnostics: providers.map((provider, index) => ({ provider,
          text: `fabric-span: boot-id=0000000${index + 1}-0000-0000-0000-000000000000` })),
        ...(repeat && { lifecycle: { openMs: 1, firstMs: 2, closeMs: 1, steadyMs: 1, steady: { exit: { status: 0 }, records } } }),
      };
    },
  };
  let previous;
  for (const [arm, ids, repeat] of [
    ["one", ["a"], false], ["supervised", ["a"], false], ["persistent-one", ["a"], true], ["span", ["a", "b"], false],
    ["persistent-span", ["a", "b"], true],
  ]) {
    const record = await runSpanBenchmark({ ...options, only: [arm], previous });
    assert.deepEqual(record.runs.at(-1).arm, arm);
    assert.deepEqual(calls.pop(), [ids, 5, 256, repeat]);
    if (previous) assert.deepEqual(record.plan, previous.plan);
    previous = { ...record, alone: [] };
  }
  await runSpanBenchmark({ ...options, only: ["span"], previous });
  assert.deepEqual(calls, []);
  for (const arm of ["wide", "supervised-wide", "persistent-wide", undefined]) {
    await assert.rejects(runSpanBenchmark({ ...options, ...(arm && { only: [arm] }) }),
      new RegExp(`arm ${arm ?? "wide"} needs 10 cores, 5 available and 512 MiB of guest RAM, 256 MiB available on provider a`));
    assert.deepEqual(calls, [], "refusal precedes any dispatch");
  }
  await runSpanBenchmark({ ...options, only: ["span", "wide"], maxRuns: 1 });
  assert.deepEqual(calls.pop(), [["a", "b"], 5, 256, false]);
  execution.providers[1].limits.cores = 4;
  await runSpanBenchmark({ ...options, only: ["one"] });
  assert.deepEqual(calls.pop(), [["a"], 5, 256, false]);
  await assert.rejects(runSpanBenchmark({ ...options, only: ["span"] }), /5 cores, 4 available on provider b/);
  execution.providers[0].limits.cores = 10;
  await assert.rejects(runSpanBenchmark({ ...options, only: ["wide"] }), /512 MiB of guest RAM, 256 MiB available/);
  await runSpanBenchmark({ ...options, matchedControls: false, only: ["wide"] });
  assert.deepEqual(calls.pop(), [["a"], 10, undefined, false]);
});

test("a large Span record reopens with all proof files and rejects malformed JSON", async t => {
  const out = await mkdtemp(join(tmpdir(), "test-span-proofs-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const providers = [{ id: "a", name: "alpha" }, { id: "b", name: "beta" }];
  const hashes = Array.from({ length: 2121 }, (_, i) => ({ path: "package/pkg-" + i + ".txt", sha256: digest(String(i)) }));
  const plan = spanPlan({ workload: "command", backend: "wasm", cpus: 1, providers, rounds: 20, warmup: false,
    work: { command: ["/bin/build"], output: "out", expected: new Map(hashes.map(h => [h.path, h.sha256])) },
    physicalHosts: providers.map(({ id }) => hostIdentity(id)), exporter: { providerId: "a", host: hostIdentity("a") },
    clientHost: hostIdentity("a"), execution: executionFor(providers) });
  const runs = Array.from({ length: plan.rounds }, (_, round) =>
    ["one", "wide", "span"].map(arm => ({ round: round + 1, arm, hashes, exitCode: 0, errors: [] }))).flat();
  const writer = await openSpanRecord(out, plan);
  const record = { mode: "span", startedAt: new Date().toISOString(), plan, kernels: [], warmup: [], runs, complete: true };
  const path = await writer.write({ ...record, runs: runs.slice(0, 2), complete: false });
  assert.deepEqual((await openSpanRecord(out, plan)).previous.runs, runs.slice(0, 2));
  assert.equal(await writer.write(record), path);
  const replay = await readFile(path);
  assert.ok(replay.length > MAX_JSON_BYTES);
  assert.throws(() => membershipWire.document(replay), /Invalid membership field JSON/);
  const reopened = await openSpanRecord(out, plan);
  assert.equal(reopened.path(), path);
  assert.equal(reopened.complete, true);
  assert.equal((await openSpanRecord(out, { ...plan, rounds: 1 })).previous, undefined);
  assert.deepEqual(reopened.previous.runs, runs);
  await writeFile(path, '{"plan":null,"plan":{}}');
  await assert.rejects(openSpanRecord(out, plan), /Invalid Span benchmark record/);
});

test("completed span records preserve warm-up, solo and measured failures on every reopen", async t => {
  const out = await mkdtemp(join(tmpdir(), "test-span-exit-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const providers = [{ id: "a", name: "a" }, { id: "b", name: "b" }];
  const plan = spanPlan({ workload: "mix", tier: "base", backend: "wasm", cpus: 1, providers, rounds: 1, warmup: true,
    work: { command: ["/bin/together"], output: "out", expected: new Map([["proof", digest("proof")]]) },
    physicalHosts: providers.map(({ id }) => hostIdentity(id)), exporter: { providerId: "a", host: hostIdentity("a") },
    clientHost: hostIdentity("a"), execution: executionFor(providers) });
  const passed = { round: 1, arm: "one", exitCode: 0, errors: [] };
  const failure = { ...passed, errors: ["output digest differs"] };
  const record = { schema: 1, mode: "span", startedAt: new Date().toISOString(), plan, complete: true, kernels: [],
    warmup: [passed], runs: [passed], mix: { alone: [passed] } };
  const writer = await openSpanRecord(out, plan);
  const path = await writer.write(record);
  for (const phase of ["warmup", "runs", "alone"]) {
    const changed = phase === "alone" ? { ...record, mix: { alone: [failure] } } : { ...record, [phase]: [failure] };
    assert.equal(await writer.write(changed), path);
    for (let repeat = 0; repeat < 2; repeat++) {
      const reopened = await openSpanRecord(out, plan);
      assert.equal(reopened.complete, true);
      assert.equal(reopened.path(), path);
      assert.equal(reopened.exitStatus, 1, `${phase} failures survive repeat ${repeat}`);
    }
  }
  await writer.write(record);
  assert.equal((await openSpanRecord(out, plan)).exitStatus, 0);
});

test("span resume binds resolved workload, resources, host identities and builds", async t => {
  const root = await mkdtemp(join(tmpdir(), "test-span-identity-work-"));
  const out = await mkdtemp(join(tmpdir(), "test-span-identity-record-"));
  t.after(() => Promise.all([root, out].map(path => rm(path, { recursive: true, force: true }))));
  const providers = [{ id: "a", name: "alpha" }, { id: "b", name: "beta" }];
  const execution = { ...executionFor(providers), env: { LANG: "C", MODE: "fixture" } };
  const configuration = {
    workload: "command", backend: "wasm", cpus: 1, providers, rounds: 1, warmup: false, execution,
    work: { command: ["/bin/build", "input"], output: "out", expected: new Map([["proof", digest("proof")], ["other", digest("other")]]) },
    physicalHosts: [hostIdentity("A"), hostIdentity("B")], exporter: { providerId: "a", host: hostIdentity("A") }, clientHost: hostIdentity("A"),
  };
  let calls = 0;
  const adapter = {
    root, method: "fixture", signal: t.signal, maxRuns: 1, sampleLoad: async () => [],
    async run({ providers: members, env }) {
      calls++;
      const output = join(root, env.FABRIC_SPAN_OUTPUT.slice(spanMount.length + 1));
      await Promise.all(["proof", "other"].map(name => writeFile(join(output, name), name)));
      return { exit: { status: 0 }, records: [], work: { start: 0, end: 1 }, agentDiagnostics: [],
        members: members.map(provider => ({ provider, backend: execution.providers[0].backend, processes: 1 })) };
    },
  };
  const record = await runSpanBenchmark({ ...configuration, ...adapter });
  assert.equal(record.complete, false);
  assert.deepEqual(record.runs[0].errors, []);
  const writer = await openSpanRecord(out, record.plan);
  const path = await writer.write(record);
  const matched = await openSpanRecord(out, record.plan);
  assert.equal(matched.path(), path);
  assert.equal(matched.previous.runs.length, 1);

  const same = spanPlan({ ...configuration,
    work: { ...configuration.work, expected: new Map([...configuration.work.expected].reverse()) },
    execution: { ...execution, env: { MODE: "fixture", LANG: "C" } },
  });
  assert.deepEqual(same, record.plan, "dictionary and manifest insertion order do not change the work");
  assert.equal((await openSpanRecord(out, same)).path(), path);

  const changedBuild = changes => ({ ...execution, providers: execution.providers.map((item, index) => index === 0 ? { ...item, ...changes } : item) });
  const changedProvider = providers.map((provider, index) => index === 0 ? { ...provider, id: "replacement" } : provider);
  const changes = [
    ["command", { work: { ...configuration.work, command: ["/bin/build", "other-input"] } }],
    ["manifest", { work: { ...configuration.work, expected: new Map([["proof", digest("changed")]]) } }],
    ["output path", { work: { ...configuration.work, output: "another-output" } }],
    ["decoder", { work: { ...configuration.work, decode: new Map([["proof", "gzip"]]) } }],
    ["memory", { execution: { ...execution, memoryMiB: 512 } }],
    ["root archive", { execution: { ...execution, rootSha256: digest("root") } }],
    ["image", { execution: { ...execution, imageIdentity: `sha256:${digest("image")}` } }],
    ["environment", { execution: { ...execution, env: { ...execution.env, MODE: "changed" } } }],
    ["working directory", { execution: { ...execution, cwd: "/work" } }],
    ["user", { execution: { ...execution, user: "1001" } }],
    ["deadline", { execution: { ...execution, deadlineMs: 90_000 } }],
    ["timeout", { execution: { ...execution, timeoutMs: 90_000 } }],
    ["provider ID", { providers: changedProvider, execution: changedBuild({ id: "replacement" }) }],
    ["physical host", { physicalHosts: [hostIdentity("replacement"), hostIdentity("B")] }],
    ["provider release", { execution: changedBuild({ release: digest("new release") }) }],
    ["kernel", { execution: changedBuild({ backend: { ...execution.providers[0].backend, wasmKernel: digest("new kernel") } }) }],
    ["span agent", { execution: { ...execution, agentSha256: digest("new agent") } }],
    ["runner", { execution: { ...execution, runnerSha256: digest("new runner") } }],
    ["additional mount", { execution: { ...execution, mounts: [{ export: "source", at: "/source", mode: "ro" }] } }],
  ];
  for (const [name, change] of changes) {
    const changed = { ...configuration, ...change };
    const plan = spanPlan(changed);
    assert.equal((await openSpanRecord(out, plan)).previous, undefined, name);
    await assert.rejects(runSpanBenchmark({ ...changed, ...adapter, previous: matched.previous }), /Cannot resume/, name);
    assert.equal(calls, 1, `${name} must be refused before any new run`);
  }
  await assert.rejects(writer.write({ ...record, plan: spanPlan({ ...configuration, execution: { ...execution, memoryMiB: 512 } }) }), /different benchmark plan/);

  const small = spanPlan({ ...configuration, workload: "hash", work: prepareSpanHashes(1) });
  const large = spanPlan({ ...configuration, workload: "hash", work: prepareSpanHashes(2) });
  await (await openSpanRecord(out, small)).write({ ...record, plan: small });
  assert.equal((await openSpanRecord(out, large)).previous, undefined, "a different --job-mib cannot reuse the smaller hash workload");

  const live = spanPlan({ ...configuration, execution: { ...execution, mounts: [{ export: "source", at: "/source", mode: "ro" }] } });
  await (await openSpanRecord(out, live)).write({ ...record, plan: live });
  assert.equal((await openSpanRecord(out, live)).previous, undefined, "unchanged live mount names do not prove immutable contents");
  const { schema, inputsSha256, resumable, ...legacy } = record.plan;
  await writeFile(path, JSON.stringify({ ...record, plan: legacy, complete: true }));
  assert.equal((await openSpanRecord(out, record.plan)).previous, undefined, "legacy records lack a safe resume identity");
});

test("prepared mix inputs have stable archive bytes and include the generated scripts", async t => {
  const first = await mkdtemp(join(tmpdir(), "test-span-input-first-"));
  const second = await mkdtemp(join(tmpdir(), "test-span-input-second-"));
  t.after(() => Promise.all([first, second].map(path => rm(path, { recursive: true, force: true }))));
  const helper = Buffer.from("fixture helper");
  const left = await prepareSpanMix(first, "base", helper);
  const right = await prepareSpanMix(second, "base", helper);
  assert.deepEqual(left.inputHashes, right.inputHashes);
  const archive = await readFile(join(first, "mix-input", "package.tar"));
  assert.equal(parseInt(archive.subarray(136, 148).toString().replaceAll("\0", "").trim(), 8), 0, "tar header mtime is independent of the client session");
  const scripts = await Promise.all(mixJobs.map(async ({ id }) => [id, await readFile(join(first, "mix-input", id), "utf8")]));
  assert.equal(left.inputHashes.scripts, digest(JSON.stringify(scripts)));
  assert.equal(left.inputHashes.tree, await fingerprintDirectory(join(first, "mix-input")));
  // Both strings produce the same awk numeric result, but they are different workload inputs.
  await writeFile(join(first, "mix-input", "source", "unit-1"), "01\n");
  assert.notEqual(left.inputHashes.tree, await fingerprintDirectory(join(first, "mix-input")));
});
