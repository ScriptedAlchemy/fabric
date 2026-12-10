import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { membershipWire } from "@fabric/contract/membership";
import { findSpanRecord, formatSpanReport, hashJobs, mixJobs, mixProcessLabel, parseSpanManifest, prepareSpanHashes, runSpanBenchmark, spanMount, writeSpanRecord } from "@fabric/bench/span";

const digest = value => createHash("sha256").update(value).digest("hex");

test("span benchmark rotates arms, splits work, verifies actual files and records every attempt", async t => {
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
    work: { expected, command: ["/bin/build"], output: "output" }, method: "fabric bench span --rounds 2",
    physicalHosts: [host("A"), host("B")], exporter: { providerId: "exporter", host: host("C") }, clientHost: host("C"),
    sampleLoad: async () => ["A", "B", "C"].map(hostId => ({ hostId, loadAverage: [1, 2, 3] })),
    signal: t.signal,
    async run({ providers: members, cpus, env, supervise, command }) {
      assert.deepEqual(command, ["/bin/build"]);
      const count = Number(env.FABRIC_SPAN_SHARD_COUNT);
      const shard = Number(env.FABRIC_SPAN_SHARD_INDEX);
      calls.push({ count, shard, names: members.map(member => member.name), cpus, supervise });
      const output = join(root, env.FABRIC_SPAN_OUTPUT.slice(spanMount.length + 1));
      if (shard === 0) {
        assert.equal(outputPaths.has(output), false);
        assert.deepEqual(readdirSync(output), []);
        outputPaths.add(output);
      } else assert.ok(outputPaths.has(output));
      for (const [index, name] of [...expected.keys()].entries()) {
        if (index % count !== shard) continue;
        const data = cpus === 10 && index === 0 ? "incorrect" : name[0];
        await writeFile(join(output, name), data);
      }
      if (supervise) spanAttempts++;
      return { exit: { status: 0 }, records: supervise ? members.map(provider => ({ provider, id: provider.id, userMs: 1,
        exit: spanAttempts === 3 && provider.id === "b" ? { error: "could not start" } : { status: 0 } })) : [],
        work: { start: shard ? 15 : 10, end: shard ? 20 : supervise ? 12 : 14 },
        agentDiagnostics: supervise ? [{ provider: members[0], text: "fabric-span: member=alpha exec-local=2 exec-remote=1" }] : [],
        members: members.map(provider => ({ provider, backend: { kind: "wasm", wasmKernel: "a".repeat(64) }, cpuMs: 1,
          processes: 1, timings: { admissionMs: 1000 } })) };
    },
  });
  assert.deepEqual(record.warmup.map(run => run.arm), ["one", "double", "span", "split"]);
  assert.deepEqual(record.runs.map(run => run.arm), ["double", "span", "split", "one", "span", "split", "one", "double"]);
  assert.equal(outputPaths.size, 12);
  assert.deepEqual(record.kernels, ["a".repeat(64)]);
  assert.deepEqual(calls.slice(0, 5), [
    { count: 1, shard: 0, names: ["alpha"], cpus: 5, supervise: false },
    { count: 1, shard: 0, names: ["alpha"], cpus: 10, supervise: false },
    { count: 1, shard: 0, names: ["alpha", "beta"], cpus: 5, supervise: true },
    { count: 2, shard: 0, names: ["alpha"], cpus: 5, supervise: false },
    { count: 2, shard: 1, names: ["beta"], cpus: 5, supervise: false },
  ]);
  const split = record.runs.find(run => run.arm === "split");
  assert.equal(split.records.length, 0);
  assert.equal(split.memberReceipts.length, 2);
  assert.deepEqual(split.roots, [{ status: 0 }, { status: 0 }]);
  assert.deepEqual(split.hashes, [...expected].map(([path, sha256]) => ({ path, sha256 })));
  assert.equal(split.workMs, 10);
  assert.deepEqual(split.loadAfter.map(load => load.hostId), ["A", "B", "C"]);
  assert.deepEqual(record.exporter, { providerId: "exporter", host: host("C") });
  assert.match(record.armMeasurements.one, /ordinary 5-vCPU fleet guest/);
  assert.match(record.armMeasurements.double, /ordinary 10-vCPU fleet guest/);
  assert.match(record.armMeasurements.span, /supervised root/);
  assert.match(record.armMeasurements.split, /static shards independently/);
  const validSpan = record.runs.find(run => run.arm === "span" && !run.errors.length);
  assert.deepEqual(validSpan.memberReceipts.map(({ provider, processes }) => [provider.name, processes]), [["alpha", 1], ["beta", 1]]);
  assert.match(validSpan.agentDiagnostics[0].text, /exec-local=2/);
  const invalidSpan = record.runs.find(run => run.arm === "span" && run.errors.length);
  assert.deepEqual(invalidSpan.errors, ["No process ran on beta"]);
  assert.equal(invalidSpan.memberReceipts[1].processes, 1, "a refused dispatch does not prove placement");
  assert.equal(invalidSpan.hashes.length, 2);
  assert.deepEqual(record.summary.map(({ files, errors }) => [files, errors]), [[4, 0], [0, 2], [2, 1], [4, 0]]);
  assert.equal(record.summary[1].medianMs, null);
  assert.deepEqual(record.summary[2].rangeMs, [2, 2]);
  assert.equal(record.summary[2].speedupOverOne, 2);
  assert.match(formatSpanReport(record), /2\.00 ms work median · 2\.00 to 2\.00 ms range · 2\.00x over one/);
  assert.deepEqual(await readdir(root), []);
  const saved = membershipWire.document(await readFile(await writeSpanRecord(record, root)));
  assert.equal(saved.mode, "span");
  assert.ok(saved.scope);
  assert.deepEqual(saved.method, record.method);
  assert.deepEqual(saved.kernels, record.kernels);
});

test("mixed span keeps solo and concurrent job evidence, even when a build fails", async t => {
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
      await writeFile(join(dir, "samples"), Array.from({ length: 100 }, (_, i) => `${(i + 1) * 50} ${(i + 1) * 10000}\n`).join(""));
    }
    if (fail) await writeFile(join(dir, "stderr"), "shared program: cannot execute\n");
    else await writeFile(join(out, "proof"), id === "threads" ? gzipSync(id) : id);
  }
  const result = (members, exit = { status: 0 }) => ({
    exit, records: [], work: { start: 10, end: 20 }, agentDiagnostics: [],
    members: members.map(provider => ({ provider, backend: { kind: "wasm", wasmKernel: "a".repeat(64) }, processes: 1 })),
  });
  let together = 0;
  let staggered = 0;
  const held = Promise.withResolvers();
  const holding = Promise.withResolvers();
  let turns = 0;
  const pending = runSpanBenchmark({
    root, providers, physicalHosts, rounds: 2, cpus: 5, backend: "wasm", workload: "mix",
    work: { command: ["/bin/together"], expected, decode: new Map([["threads/proof", "gzip"]]), output: "out", tier: "base", jobs: mixJobs, inputHashes: { helper: digest("fixture"), package: digest("package") } },
    method: "fabric bench span --workload mix",
    exporter: { providerId: "a", host: physicalHosts[0] }, clientHost: physicalHosts[0],
    sampleLoad: async () => physicalHosts.map(({ id }) => ({ hostId: id, loadAverage: [1, 2, 3] })),
    signal: t.signal,
    async waitForTurn() {
      calls.push("turn");
      if (++turns === 1) {
        holding.resolve();
        await held.promise;
      }
    },
    async run({ command, cpus, providers: members, env, supervise }) {
      const solo = mixJobs.find(({ id }) => command[0] === `${spanMount}/mix-input/${id}`);
      const alone = solo !== undefined;
      const spaced = command[3] === "fabric-mix-staggered";
      const failedBuild = supervise && !spaced && ++together === 3;
      calls.push({ alone: Boolean(alone), spaced: Boolean(spaced), cpus, members: members.map(m => m.id) });
      for (const { id } of solo ? [solo] : mixJobs) await finish(id, env, { alone, fail: failedBuild && id === "build" });
      const run = result(members, { status: failedBuild ? 1 : 0 });
      if (!supervise) return run;
      const missing = spaced && ++staggered === 3;
      return { ...run,
        records: missing ? [] : [{ id: "remote", provider: members[2], argv0: `${spanMount}/mix-input/threads`, label: "threads", exit: { status: 0 } }],
        agentDiagnostics: members.map(provider => ({ provider, text: `fabric-span: member=${provider.name}` })),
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
  await holding.promise;
  assert.deepEqual(calls, ["turn"]);
  held.resolve();
  const record = await pending;
  // Each solo job and each later arm waits for its turn before it starts guests.
  assert.equal(calls[0], "turn");
  assert.equal(calls[1].alone, true);
  assert.equal(calls[2], "turn");
  assert.equal(calls.filter(call => call === "turn").length, 7 + 15);
  assert.ok(record.method.some(line => line.includes("--wait-while")));
  calls.splice(0, calls.length, ...calls.filter(call => call !== "turn"));
  for (const call of calls.slice(0, 7)) assert.deepEqual(call, { alone: true, spaced: false, cpus: 5, members: ["a"] });
  assert.equal(calls[7].alone, false);
  assert.deepEqual(record.mix.alone.map(run => [run.arm, run.job, run.jobs.length]), mixJobs.map(({ id }) => ["alone", id, 1]));
  assert.ok(record.mix.alone.every(({ jobs: [job], errors, loadBefore, loadAfter }) => job.durationMs === 1000 && job.outputCorrect &&
    job.slowdown === null && !errors.length && loadBefore.length === 3 && loadAfter.length === 3));
  assert.equal(record.complete, true);
  assert.equal(record.remaining, 0);
  assert.deepEqual(record.warmup.map(run => run.arm), ["one", "wide", "span", "batch", "span-staggered"]);
  assert.equal(record.runs.length, 10);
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
  assert.ok(record.runs.some(run => run.arm === "span-staggered" && run.errors.includes("No process ran on b, c")));
  const batch = record.runs.find(run => run.arm === "batch");
  assert.deepEqual(batch.jobs.find(job => job.id === "build").providers, [providers[1]]);
  const spanSummary = record.summary.find(item => item.arm === "span").jobs;
  assert.deepEqual(spanSummary.find(job => job.id === "build"), { id: "build", aloneMs: 1000, passed: 1, failed: 1,
    medianMs: 2000, rangeMs: [2000, 2000], medianSlowdown: 2, slowdownRange: [2, 2], placements: { a: 1 } });
  assert.deepEqual(spanSummary.find(job => job.id === "threads").placements, { c: 2 });
  assert.deepEqual(spanSummary.find(job => job.id === "probe").probe, { p50Ms: .5, p95Ms: .95, p99Ms: .99, worstP99Ms: .99 });
  assert.match(formatSpanReport(record), /^ {2}probe {2}2\.0 s median · 2\.00x alone · late p50 0\.50 p95 0\.95 p99 0\.99 ms · a 2 · 0 failed$/m);
  assert.ok(record.doesNotShow.some(line => line.includes("private writable root")));
  assert.deepEqual(await readdir(root), []);
});

test("a span benchmark writes each run as it ends, and a rerun with the same plan measures only the missing runs, chosen arms first", async t => {
  const root = await mkdtemp(join(tmpdir(), "test-span-resume-"));
  const out = await mkdtemp(join(tmpdir(), "test-span-records-"));
  t.after(() => Promise.all([root, out].map(dir => rm(dir, { recursive: true, force: true }))));
  const providers = [{ id: "a", name: "alpha" }, { id: "b", name: "beta" }];
  const host = id => ({ id, hardwareModel: "fixture", cores: 10, platform: "linux", architecture: "arm64" });
  const expected = parseSpanManifest(JSON.stringify({ "a.txt": digest("a") }));
  const plan = { workload: "command", backend: "wasm", cpus: 5, providers: ["alpha", "beta"], rounds: 2, warmup: false };
  const arms = [];
  async function session(maxRuns, only) {
    const found = await findSpanRecord(out, plan);
    let path = found?.path;
    const written = [];
    const record = await runSpanBenchmark({
      root, providers, rounds: 2, cpus: 5, backend: "wasm", workload: "command", warmup: false, maxRuns, ...(only && { only }),
      ...(found && { previous: found.progress }),
      work: { expected, command: ["/bin/build"], output: "output" }, method: "fabric bench span --no-warmup",
      physicalHosts: [host("A"), host("B")], exporter: { providerId: "a", host: host("A") }, clientHost: host("A"),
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
        path = await writeSpanRecord(record, out, path);
        written.push(membershipWire.document(await readFile(path)).runs.length);
      },
    });
    return { record, written, path };
  }

  const first = await session(3, ["span", "one"]);
  assert.deepEqual(first.written, [1, 2, 3], "the record on disk grows after every run");
  assert.deepEqual([first.record.complete, first.record.remaining], [false, 5]);
  assert.match(formatSpanReport(first.record), /5 planned runs remain/);
  const second = await session(undefined);
  assert.equal(second.path, first.path, "the rerun continues the same file");
  assert.deepEqual(second.written, [4, 5, 6, 7, 8]);
  assert.equal(arms.length, 10, "eight runs, two of them split into two shards, and none measured twice");
  assert.deepEqual(first.record.runs.map(run => `${run.round} ${run.arm}`), ["1 span", "2 span", "1 one"], "--only takes its arms first, in its order");
  assert.deepEqual(second.record.runs.map(run => `${run.round} ${run.arm}`),
    ["1 span", "2 span", "1 one", "1 double", "1 split", "2 split", "2 one", "2 double"]);
  assert.equal(second.record.startedAt, first.record.startedAt);
  assert.deepEqual([second.record.complete, second.record.remaining], [true, 0]);
  assert.match(second.record.method[1], /^No warm-up/);
  assert.equal((await findSpanRecord(out, plan)).complete, true);
  await assert.rejects(session(1, ["wide"]), /Unknown arm wide\. This benchmark has one, double, span, split\./);
  assert.equal(await findSpanRecord(out, { ...plan, rounds: 3 }), undefined, "another plan starts its own record");
  assert.deepEqual((await readdir(out)).filter(name => name.endsWith(".json")).length, 1);
});
