import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { membershipWire } from "@fabric/contract/membership";
import { formatSpanReport, hashJobs, parseSpanManifest, prepareSpanHashes, runSpanBenchmark, spanMount, writeSpanRecord } from "@fabric/bench/span";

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
