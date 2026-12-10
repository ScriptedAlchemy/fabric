import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { membershipWire } from "@fabric/contract/membership";
import { hashJobs, parseSpanManifest, prepareSpanHashes, runSpanBenchmark, spanMount, writeSpanRecord } from "@fabric/bench/span";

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
  const record = await runSpanBenchmark({
    root, providers, rounds: 2, cpus: 5, backend: "wasm", workload: "command",
    work: { expected, command: ["/bin/build"], output: "output" }, method: "fabric bench span --rounds 2",
    physicalHosts: [{ id: "A", hardwareModel: "test" }, { id: "B", hardwareModel: "test" }],
    sampleLoad: async () => [[1, 2, 3], [4, 5, 6]],
    signal: t.signal,
    async run({ providers: members, cpus, env, supervise, command }) {
      assert.deepEqual(command, ["/bin/build"]);
      const count = Number(env.FABRIC_SPAN_SHARD_COUNT);
      const shard = Number(env.FABRIC_SPAN_SHARD_INDEX);
      calls.push({ count, shard, names: members.map(member => member.name), cpus, supervise });
      const output = join(root, env.FABRIC_SPAN_OUTPUT.slice(spanMount.length + 1));
      for (const [index, name] of [...expected.keys()].entries()) {
        if (index % count !== shard) continue;
        const data = cpus === 10 && index === 0 ? "incorrect" : name[0];
        await writeFile(join(output, name), data);
      }
      return { exit: { status: 0 }, records: members.map(provider => ({ provider, id: provider.id, userMs: 1 })),
        members: members.map(provider => ({ provider, backend: { kind: "wasm", wasmKernel: "a".repeat(64) }, cpuMs: 1 })) };
    },
  });
  assert.deepEqual(record.runs.map(run => run.arm), ["one", "double", "span", "split", "double", "span", "split", "one"]);
  assert.deepEqual(record.kernels, ["a".repeat(64)]);
  assert.deepEqual(calls.slice(0, 5), [
    { count: 1, shard: 0, names: ["alpha"], cpus: 5, supervise: true },
    { count: 1, shard: 0, names: ["alpha"], cpus: 10, supervise: true },
    { count: 1, shard: 0, names: ["alpha", "beta"], cpus: 5, supervise: true },
    { count: 2, shard: 0, names: ["alpha"], cpus: 5, supervise: false },
    { count: 2, shard: 1, names: ["beta"], cpus: 5, supervise: false },
  ]);
  const split = record.runs.find(run => run.arm === "split");
  assert.equal(split.records.length, 2);
  assert.equal(split.memberReceipts.length, 2);
  assert.deepEqual(split.roots, [{ status: 0 }, { status: 0 }]);
  assert.deepEqual(split.hashes, [...expected].map(([path, sha256]) => ({ path, sha256 })));
  assert.deepEqual(record.summary.map(({ files, errors }) => [files, errors]), [[4, 0], [0, 2], [4, 0], [4, 0]]);
  assert.equal(record.summary[1].medianMs, null);
  assert.deepEqual(await readdir(root), []);
  const saved = membershipWire.document(await readFile(await writeSpanRecord(record, root)));
  assert.equal(saved.mode, "span");
  assert.ok(saved.scope);
  assert.deepEqual(saved.method, record.method);
  assert.deepEqual(saved.kernels, record.kernels);
});
