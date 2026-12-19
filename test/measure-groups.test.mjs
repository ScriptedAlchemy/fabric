import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { compareGroups, createGroupsFixture, measureGroups } from "../scripts/measure-groups.mjs";
import { realDecoders, realExpected, realJobs, realProbeSamples, realScripts } from "../packages/bench/src/span-mix-real.ts";

const exec = promisify(execFile);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

test("Groups fixture keeps the real scripts, proofs and reservations in both scratch modes", async () => {
  const one = createGroupsFixture(["origin"]);
  const two = createGroupsFixture(["origin", "peer"]);
  const shared = createGroupsFixture(["origin", "peer"], true);
  for (const providers of [[], [""], ["same", "same"], ["one", "two", "three"]]) {
    assert.throws(() => createGroupsFixture(providers), /one or two distinct/);
  }
  assert.deepEqual(two, createGroupsFixture(["origin", "peer"]));
  assert.deepEqual(two.plan.groups.map(({ id, cpus, memoryMiB }) => ({ id, cpus, memoryMiB })),
    realJobs.map(({ id, cpus, memoryMiB }) => ({ id, cpus, memoryMiB: id === "gzip" ? 2048 : memoryMiB })));
  assert.ok(one.plan.groups.every(({ provider }) => provider === "origin"));
  assert.deepEqual(two.plan.groups.filter(({ provider }) => provider === "origin").map(({ id }) => id),
    ["pigz", "browser", "install", "c-build", "gzip", "probe"]);
  for (const [provider, cpus, memoryMiB] of [["origin", 20, 7424], ["peer", 13, 7168]]) {
    const groups = two.plan.groups.filter(group => group.provider === provider);
    assert.equal(groups.reduce((sum, group) => sum + group.cpus, 0), cpus);
    assert.equal(groups.reduce((sum, group) => sum + group.memoryMiB, 0), memoryMiB);
  }
  assert.deepEqual(two.decoders, realDecoders);
  assert.equal(two.expected.size, realExpected.size + 1);
  for (const [key, digest] of realExpected) assert.equal(two.expected.get(key), digest);
  for (const [index, group] of two.plan.groups.entries()) {
    const [sh, flag, script] = group.command;
    assert.deepEqual([sh, flag], ["/bin/sh", "-c"]);
    await exec(sh, ["-n", "-c", script]);
    assert.deepEqual(shared.plan.groups[index], { ...group,
      command: [sh, flag, script.replace('/tmp/fabric-groups.XXXXXXXX', '"$out/.scratch.XXXXXXXX"')] });
    assert.equal(one.plan.groups[index].command[2], script);
    const { setup, body } = realScripts[group.id];
    if (setup) assert.ok(script.includes(setup));
    if (body) assert.ok(script.includes(body));
    else assert.ok(script.includes('/opt/span/mix-work probe ' + realProbeSamples + ' "$out/samples" ""'));
    for (const { path, sha256 } of group.outputs) {
      const key = group.id + "/" + path;
      assert.equal(sha256, realDecoders.has(key) ? undefined : two.expected.get(key));
    }
  }
});

test("the guest wrapper records success and setup failure and removes shared scratch", async t => {
  const root = await mkdtemp(join(tmpdir(), "groups-wrapper-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const gzip = createGroupsFixture(["origin"], true).plan.groups.find(({ id }) => id === "gzip");
  await writeFile(join(root, "uptime"), "10.00 0.00\n");
  const shell = gzip.command[2]
    .replace("out=/out", 'out="$1"')
    .replaceAll("</proc/uptime", '<"$out/uptime"')
    .replace("cat /proc/stat /proc/meminfo", "printf 'guest counters\\n'")
    .replace("cat /proc/sys/kernel/random/boot_id", "printf 'guest boot\\n'");
  const run = script => exec("/bin/sh", ["-c", script, "groups-test", root]);
  await run(shell.replace(realScripts.gzip.body, 'printf worked > "$out/proof"'));
  assert.equal(await readFile(join(root, "proof"), "utf8"), "worked");
  assert.equal(await readFile(join(root, "result"), "utf8"), "10.00 0\n");
  assert.ok(!(await readdir(root)).some(name => name.startsWith(".scratch.")));
  await rm(join(root, "start"));
  await assert.rejects(run(shell.replace("  snapshot work", "  exit 7\n  snapshot work")), { code: 7 });
  assert.equal(await readFile(join(root, "result"), "utf8"), "10.00 7\n");
  await assert.rejects(readFile(join(root, "start")), { code: "ENOENT" });
  assert.ok(!(await readdir(root)).some(name => name.startsWith(".scratch.")));
});

async function writeGroupsCli(root) {
  const cli = join(root, "cli.mjs");
  await writeFile(cli, `
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { gzipSync, zstdCompressSync } from "node:zlib";
const [verb, plan, imageFlag, image, outFlag, out, deadlineFlag, deadline, json, ...extra] = process.argv.slice(2);
const arm = basename(dirname(out));
const two = arm.endsWith("-two");
if (image.startsWith("workspace") || image === "compare-workspace") assert.deepEqual(extra, ["--workspace", ${JSON.stringify(join(root, "snapshot"))}]);
else if (!process.send) assert.deepEqual(extra, []);
assert.deepEqual([verb, basename(plan), imageFlag, outFlag, basename(out), deadlineFlag, deadline, json],
  ["groups", "plan.json", "--image", "--out", "outputs", "--deadline", "12m", "--json"]);
const { groups } = JSON.parse(await readFile(plan, "utf8"));
const sampleCount = ${realProbeSamples};
const deadlines = Array.from({ length: sampleCount }, (_, index) => (index + 1) * 50);
await mkdir(out);
const receipts = [];
for (const [index, group] of groups.entries()) {
  const directory = join(out, group.id);
  const outputs = [];
  await mkdir(directory);
  for (const { path } of group.outputs) {
    const key = group.id + "/" + path;
    const busy = { "stats-setup": 100, "stats-work": 145, "stats-end": 370 }[path];
    let bytes = {
      setup: "10.25\\n", start: "10.25 12.00\\n", result: "15.40 0\\n",
      "boot-id": "00000000-0000-0000-0000-" + String(index + 1).padStart(12, "0") + "\\n",
      "clock-ticks": "100\\n",
      "deadlines.txt": deadlines.join("\\n") + "\\n",
      samples: "count " + sampleCount + "\\n" + deadlines.map(deadline => deadline + " 2000000\\n").join(""),
    }[path] ?? key;
    if (busy !== undefined) bytes = "cpu  " + busy + " 0 11 1355 0 2 3 0 5 0\\ncpu0 1 0 1 2 0 0 0 0 0 0\\n" +
      "MemTotal: 2048000 kB\\nMemAvailable: 1216000 kB\\nShmem: 882 kB\\n";
    if (image === "bad-samples" && path === "samples") bytes = "count 1\\n50 0\\n";
    if (path.endsWith(".gz") && group.id.includes("-") && /^(pigz|gzip)-/.test(group.id)) {
      bytes = group.id.endsWith("-0") ? group.id.split("-")[0] + "/" : path;
      if (image === "corrupt-part") bytes = "wrong";
    }
    if (path.endsWith(".gz")) {
      const corrupt = (image === "bad-archive" || (image === "compare-proof" && two)) && group.id === "pigz";
      bytes = gzipSync(corrupt ? "wrong" : bytes, { level: two ? 1 : 9 });
    }
    if (path.endsWith(".zst")) bytes = zstdCompressSync(bytes);
    if (image === "cli-failure" && group.id === "project-test" && path === "proof") continue;
    await writeFile(join(directory, path), bytes);
    outputs.push({ path, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  if (process.send && !(image === "missing" && group.id === "pigz-0")) {
    process.send({ type: "group-ready", id: group.id, directory, outputs });
  }
  const name = group.provider ?? (image === "outside" ? "third" : "peer");
  const provider = { name, id: image === "compare-provider" && two && name === "peer" ? "replaced" : name };
  const kernel = image === "compare-kernel" && two && name === "peer" ? "f" : "a";
  const root = image === "compare-root" && two ? "c" : "b";
  const receipt = { kind: "guest", provider, backend: { kind: "native-vm", nativeLinuxImage: kernel.repeat(64) },
    placement: { onlineCpus: group.cpus }, root: { sha256: root.repeat(64) } };
  receipts.push({ id: group.id, provider, outcome: { status: "done", exitCode: 0, receipt }, outputs });
}
if (process.send) {
  const verdict = await new Promise(resolve => {
    process.once("message", resolve);
    process.once("disconnect", resolve);
    process.send({ type: "groups-ready" });
  });
  process.removeAllListeners("message");
  if (process.connected) process.disconnect();
  if (verdict !== "verified") process.exitCode = 1;
}
if (image === "missing-receipt") delete receipts[0].outcome.receipt;
if (image === "changed-root") receipts[1].outcome.receipt.root.sha256 = "c".repeat(64);
if (image === "bad-placement") receipts[0].provider.name = "unexpected-provider";
if (image === "bad-receipt-digest") receipts[0].outputs[0].sha256 = "a".repeat(64);
if (image === "cli-failure" || (image === "compare-incomplete" && arm === "round-2-two")) {
  process.exitCode = 7;
  console.error("fixture guest failed");
}
console.log(JSON.stringify({ published: image === "missing-publication" ? undefined : image !== "cli-failure", groups: receipts,
  image: { identity: "sha256:" + (image === "compare-image" && two ? "f" : "e").repeat(64), platform: "linux/arm64" },
  workspaceSha256: image === "workspace" ? "d".repeat(64) : image === "compare-workspace" ? (two ? "f" : "d").repeat(64) : undefined }));
`);
  return cli;
}

function proofFixture(...args) {
  const fixture = createGroupsFixture(...args);
  for (const key of realExpected.keys()) fixture.expected.set(key, hash(key));
  return fixture;
}

test("measures through owner verification and retains CLI and verification failures", async t => {
  const root = await mkdtemp(join(tmpdir(), "groups-harness-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = await writeGroupsCli(root);
  const providers = ["origin", "peer"];
  const fixture = proofFixture(providers);
  const run = image => measureGroups({ image, out: join(root, image), providers }, { cli, fixture });
  const split = createGroupsFixture(providers, false, undefined, 2);
  split.expected = fixture.expected;
  const measureSplit = (image, out, history = []) => measureGroups({ image, out: join(root, out), providers,
    compressionParts: 2, history }, { cli, fixture: split });
  const sharded = await measureSplit("split", "split");
  assert.equal(sharded.ok, true, sharded.errors.join(", "));
  assert.equal(sharded.assembled.length, 4);
  for (const archive of sharded.assembled) assert.equal(archive.decodedSha256, hash(archive.key));
  const history = [join(root, "split/result.json")];
  assert.equal((await measureSplit("split", "learned", history)).ok, true);
  await assert.rejects(measureSplit("different", "different", history), /Incompatible/);
  assert.equal((await measureSplit("corrupt-part", "corrupt")).ok, false);
  await assert.rejects(readdir(join(root, "corrupt/assembled")), { code: "ENOENT" });
  for (const image of ["streamed", "missing", "outside", "corrupt-part"]) {
    const out = join(root, image + "-stream");
    const record = await measureGroups({ image, out, providers, compressionParts: 2, pipeline: true, workStealing: true },
      { cli, fixture: split });
    assert.equal(record.ok, image === "streamed", record.errors.join(", "));
    if (image === "corrupt-part" || image === "missing") assert.equal(record.cliExit.code, 1);
    if (record.ok) {
      assert.equal(record.assembled.length, 4);
      for (const archive of record.assembled) assert.equal(archive.decodedSha256, hash(archive.key));
    } else await assert.rejects(readdir(join(out, "assembled")), { code: "ENOENT" });
  }
  const success = await run("success");
  assert.equal(success.ok, true, JSON.stringify(success.errors));
  assert.deepEqual(success.cliExit, { code: 0, signal: null, error: undefined });
  assert.ok(success.elapsedMs >= success.cliMs);
  assert.equal(success.scratch, "guest-private");
  assert.equal(success.receipts.groups.length, realJobs.length);
  assert.equal(success.groups.length, realJobs.length);
  const probe = success.groups.find(({ id }) => id === "probe").observation.probe;
  assert.equal(probe.mode, "fixed-window");
  assert.equal(probe.sampleCount, realProbeSamples);
  assert.equal(probe.p99Ms, 2);
  for (const group of success.groups) {
    assert.equal(group.observation.setupMs, 1750);
    assert.equal(group.observation.durationMs, 3400);
    assert.deepEqual(group.observation.guestUptimeSeconds, { setup: 10.25, work: 12, end: 15.4 });
    assert.equal(group.guest.setupCpuSeconds, 0.45);
    assert.equal(group.guest.workCpuSeconds, 2.25);
    assert.equal(group.guest.end.memoryKiB.Shmem, 882);
    for (const output of group.outputs) {
      const key = group.id + "/" + output.path;
      if (realDecoders.has(key)) {
        assert.equal(output.decodedSha256, hash(key));
        assert.notEqual(output.sha256, output.decodedSha256);
      }
    }
  }
  await assert.rejects(run("success"), { code: "EEXIST" });
  const workspace = join(root, "snapshot");
  for (const image of ["workspace", "workspace-missing-digest"]) {
    const result = await measureGroups({ image, workspace, out: join(root, image), providers }, { cli, fixture });
    assert.equal(result.ok, image === "workspace", JSON.stringify(result.errors));
    assert.equal(result.workspace, workspace);
    if (!result.ok) assert.deepEqual(result.errors, ["Missing workspace digest"]);
  }
  for (const [image, error] of [["bad-archive", /SHA-256 mismatch for pigz\/linux-1.tar.gz/],
    ["missing-receipt", /missing or mismatched native guest receipt/],
    ["changed-root", /Expected one immutable root/],
    ["missing-publication", /did not publish/],
    ["bad-samples", /probe: Missing or invalid probe samples/],
    ["bad-placement", /pigz: expected provider origin, received unexpected-provider/],
    ["bad-receipt-digest", /CLI and owner output digests differ for pigz\/linux-1.tar.gz/],
    ["cli-failure", /Groups CLI failed: 7/]]) {
    const failure = await run(image);
    assert.equal(failure.ok, false);
    assert.match(failure.errors.join("\n"), error);
    assert.equal(failure.receipts.groups.length, realJobs.length);
    const stored = JSON.parse(await readFile(join(root, image, "result.json"), "utf8"));
    assert.deepEqual(stored, JSON.parse(JSON.stringify(failure)));
  }
  const failed = JSON.parse(await readFile(join(root, "cli-failure", "result.json"), "utf8"));
  assert.ok(failed.errors.includes("Missing or nonregular output project-test/proof"));
  assert.match(await readFile(join(root, "cli-failure", "cli.stderr"), "utf8"), /fixture guest failed/);
});

function comparisonPool(providers, ids) {
  const hosts = new Map(providers.map((name, index) => [name, ids[index]]));
  return {
    registry: {
      async refresh() {},
      list: () => providers.map(name => ({ state: "ready", capabilities: { id: name, name, backends: [{ kind: "native-vm" }] } })),
    },
    async sampleHost(id) {
      assert.ok(hosts.has(id));
      return { identity: { id: hosts.get(id) }, loadAverage: id === "origin" ? [1, 2, 3] : [4, 5, 6] };
    },
  };
}

test("paired Groups runs alternate, match decoded proofs and count physical placement", async t => {
  const root = await mkdtemp(join(tmpdir(), "groups-paired-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const providers = ["origin", "peer"];
  const ids = [hash("first host"), hash("second host")];
  const cli = await writeGroupsCli(root);
  const options = { image: "compare-split", out: join(root, "paired"), providers, rounds: 2, compressionParts: 2 };
  const deps = { cli, pool: comparisonPool(providers, ids), createFixture: proofFixture };
  const record = await compareGroups(options, deps);
  assert.equal(record.ok, true, record.errors.join("\n"));
  assert.deepEqual(record.runs.map(({ round, arm }) => [round, arm]), [[1, "one"], [1, "two"], [2, "two"], [2, "one"]]);
  assert.deepEqual(record.kernels, ["a".repeat(64)]);
  assert.equal(record.inputs.imageIdentity, "sha256:" + "e".repeat(64));
  assert.equal(record.inputs.rootSha256, "b".repeat(64));
  assert.deepEqual(record.hostIds, ids);
  assert.equal(Object.keys(record.proofs).length, realExpected.size + 1);
  assert.equal(record.proofs["pigz/linux-1.tar.gz"], hash("pigz/linux-1.tar.gz"));
  const archiveHashes = new Set();
  for (const attempt of record.runs) {
    const result = JSON.parse(await readFile(join(options.out, attempt.result), "utf8"));
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(attempt.elapsedMs, result.elapsedMs);
    assert.equal(attempt.postCliMs, result.elapsedMs - result.cliMs);
    assert.deepEqual(attempt.before.hosts.map(host => host.loadAverage), [[1, 2, 3], [4, 5, 6]]);
    assert.deepEqual(attempt.after.hosts.map(host => host.identity.id), ids);
    assert.deepEqual(attempt.proofs, record.proofs);
    const counts = Object.values(attempt.groupsByHost);
    assert.equal(counts.length, attempt.arm === "one" ? 1 : 2);
    assert.ok(counts.every(count => count > 0));
    assert.equal(counts.reduce((sum, count) => sum + count, 0), result.receipts.groups.length);
    archiveHashes.add(result.assembled.find(({ key }) => key === "pigz/linux-1.tar.gz").sha256);
  }
  assert.equal(archiveHashes.size, 2);
  assert.equal(new Set(record.runs.map(run => run.result)).size, 4);
  for (const arm of ["one", "two"]) {
    const [minMs, maxMs] = record.runs.filter(run => run.arm === arm).map(run => run.elapsedMs).sort((a, b) => a - b);
    assert.deepEqual(record.summary[arm], { minMs, medianMs: (minMs + maxMs) / 2, maxMs });
  }
  assert.equal(record.summary.ratioOfMedians, record.summary.one.medianMs / record.summary.two.medianMs);
  assert.deepEqual(JSON.parse(await readFile(join(options.out, "result.json"), "utf8")), JSON.parse(JSON.stringify(record)));
  await assert.rejects(compareGroups(options, deps), { code: "EEXIST" });
});

test("paired Groups withhold a ratio for aliases, idle peers, changed inputs or incomplete rounds", async t => {
  const root = await mkdtemp(join(tmpdir(), "groups-paired-refusal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const providers = ["origin", "peer"];
  const ids = [hash("first host"), hash("second host")];
  const cli = await writeGroupsCli(root);
  const deps = { cli, pool: comparisonPool(providers, ids), createFixture: proofFixture };
  const check = async (name, error, runCount, options = {}, overrides = {}) => {
    const out = join(root, name);
    const record = await compareGroups({ image: "compare-" + name, out, providers, rounds: 1, ...options }, { ...deps, ...overrides });
    assert.equal(record.ok, false);
    assert.match(record.errors.join("\n"), error);
    assert.equal(record.runs.length, runCount);
    const stored = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
    assert.equal(stored.ok, false);
    assert.equal(stored.summary, undefined);
    return stored;
  };
  await check("alias", /share a physical host identity/, 1, {}, { pool: comparisonPool(providers, [ids[0], ids[0]]) });
  await assert.rejects(readFile(join(root, "alias/round-1-one/result.json")), { code: "ENOENT" });
  await check("idle", /No verified workload ran on peer/, 2, {}, {
    createFixture(...args) {
      const fixture = proofFixture(...args);
      for (const group of fixture.plan.groups) group.provider = "origin";
      return fixture;
    },
  });
  await check("provider", /guest receipt does not match the sampled provider/, 2);
  await check("kernel", /Expected one native Linux image digest/, 2);
  await check("image", /input or image evidence changed/, 2);
  await check("root", /input or image evidence changed/, 2);
  await check("workspace", /input or image evidence changed/, 2, { workspace: join(root, "snapshot") });
  await check("proof", /SHA-256 mismatch for pigz\/linux-1.tar.gz/, 2);
  const partial = await check("incomplete", /Round 2 two: Groups CLI failed: 7/, 3, { rounds: 2 });
  assert.deepEqual(partial.runs.map(run => run.ok), [true, true, false]);
});

test("the recorded mixed comparison includes only complete pairs with stable background containers", async () => {
  const record = JSON.parse(await readFile(new URL("../demos/cluster/results/groups-mix-real-two-host-2026-12-12.json", import.meta.url)));
  const pairs = record.pairs.filter(pair => pair.stableContainers);
  assert.equal(pairs.length, 5);
  for (const arm of ["one", "two"]) {
    const samples = pairs.map(pair => pair[arm]);
    const times = samples.map(sample => sample.elapsedMs).sort((a, b) => a - b);
    assert.deepEqual(record.stablePairSummary[arm].elapsedMs, { min: times[0], median: times[2], max: times[4] });
    for (const sample of samples) {
      assert.equal(sample.proofs, 10);
      assert.equal(Object.keys(sample.jobs).length, 8);
      assert.equal(new Set(Object.values(sample.jobs).map(job => job.host)).size, arm === "one" ? 1 : 2);
      assert.equal(sample.probe.sampleCount, 200);
      const { pigz, "project-build": build } = sample.jobs;
      assert.ok(pigz.workCpuSeconds > 0 && build.workCpuSeconds > 0);
      assert.ok(Math.min(pigz.endAt, build.endAt) > Math.max(pigz.workAt, build.workAt));
    }
  }
  const { one, two } = record.stablePairSummary;
  assert.equal(record.ratioOfMedians, Number((one.elapsedMs.median / two.elapsedMs.median).toFixed(4)));
});

test("the capacity observation counts guest ticks once over a common interval", async () => {
  const record = JSON.parse(await readFile(new URL("../demos/cluster/results/groups-capacity-2026-12-12.json", import.meta.url)));
  for (const trial of record.cases) {
    const times = trial.traces.map(trace => trace.samples);
    const origin = BigInt(times[0][0][0]);
    const offset = sample => Number(BigInt(sample[0]) - origin);
    const start = Math.min(...times.map(samples => offset(samples[0])));
    const end = Math.max(...times.map(samples => offset(samples.at(-1))));
    const ticks = times.reduce((sum, samples) => sum + samples.at(-1)[1] - samples[0][1], 0);
    assert.equal(trial.intervalSeconds, (end - start) / 1e9);
    assert.equal(trial.averageActiveGuestCpus, ticks / 100 / trial.intervalSeconds);
    for (const [i, group] of trial.plan.groups.entries()) {
      assert.equal(trial.receipts[i].provider.name, group.provider);
      assert.equal(trial.receipts[i].placement.onlineCpus, group.cpus);
      assert.equal(trial.receipts[i].outputs.find(output => output.path === "digests").sha256,
        group.outputs.find(output => output.path === "digests").sha256);
    }
  }
});

test("the 40-task capacity check uses the entire command and verifies both groups", async () => {
  const record = JSON.parse(await readFile(new URL("../demos/cluster/results/groups-capacity-2026-12-12.json", import.meta.url)));
  for (const trial of record.fortyTaskCheck.cases) {
    assert.equal(trial.qemu.length, 2);
    const cpuMs = trial.qemu.reduce((sum, vm) => {
      assert.equal(vm.finalSample, "zombie");
      return sum + (vm.after.guestTicks - vm.before.guestTicks) * 1000 / vm.clockTicksPerSecond;
    }, 0);
    assert.equal(trial.wholeCommandGuestCpus, cpuMs / trial.commandElapsedMs);
    assert.equal(trial.receipts.length, 2);
    for (const [i, receipt] of trial.receipts.entries()) {
      const group = trial.plan.groups[i];
      assert.equal(receipt.provider.name, group.provider);
      assert.equal(receipt.placement.onlineCpus, group.cpus);
      assert.equal(receipt.outputs.find(output => output.path === "digests").sha256,
        group.outputs.find(output => output.path === "digests").sha256);
    }
  }
});

test("workspace runs reuse the prepared project only for build and tests", async () => {
  const providers = ["first", "second"];
  const plain = createGroupsFixture(providers);
  const prepared = createGroupsFixture(providers, false, "snapshot");
  assert.deepEqual(prepared.expected, plain.expected);
  assert.deepEqual(prepared.decoders, plain.decoders);
  for (const [index, job] of prepared.plan.groups.entries()) {
    const original = plain.plan.groups[index];
    if (job.id !== "project-build" && job.id !== "project-test") {
      assert.deepEqual(job, original);
      continue;
    }
    const [sh, flag, script] = job.command;
    await exec(sh, ["-n", flag, script]);
    assert.deepEqual({ ...job, command: original.command }, original);
    assert.match(script, /cd \/workspace\/project/);
    assert.doesNotMatch(script, /tar -xf/);
    assert.ok(script.includes(realScripts[job.id].body));
    assert.equal(script.includes("cp /opt/span/kernel/"), job.id === "project-build");
  }
  assert.throws(() => createGroupsFixture(providers, true, "snapshot"), /Usage/);
  assert.throws(() => createGroupsFixture(providers, false, ""), /Usage/);
});

test("the workspace comparison keeps the two warm-ups and every alternating verified pair", async () => {
  const record = JSON.parse(await readFile(new URL("../demos/cluster/results/groups-workspace-2026-12-12.json", import.meta.url)));
  const [origin, peer] = Object.keys(record.providers);
  assert.equal(new Set(Object.values(record.providers)).size, 2);
  assert.equal(record.isolation.length, 2);
  assert.equal(new Set(record.isolation.map(r => r.filesSha256)).size, 1);
  for (const run of record.isolation) assert.deepEqual(run.edits, [origin, peer]);
  assert.deepEqual(record.warmups.map(r => r.arm), ["two", "one"]);
  assert.deepEqual(record.runs.map(r => [r.round, r.arm]), [1, 2, 3, 4, 5].flatMap(round =>
    (round % 2 ? ["one", "two"] : ["two", "one"]).map(arm => [round, arm])));
  const expected = createGroupsFixture([origin, peer]).expected;
  assert.deepEqual(record.expected, Object.fromEntries(expected));
  for (const run of [...record.warmups, ...record.runs]) {
    const providers = run.arm === "two" ? [origin, peer] : [origin];
    assert.equal(run.proofs, expected.size);
    assert.equal(run.probe.sampleCount, realProbeSamples);
    for (const job of createGroupsFixture(providers).plan.groups) {
      assert.equal(run.jobs[job.id].host, job.provider);
    }
    const build = run.jobs["project-build"], compress = run.jobs.pigz;
    assert.ok(build.cpuSeconds > 0 && compress.cpuSeconds > 0);
    assert.ok(Math.max(build.workAt, compress.workAt) < Math.min(build.endAt, compress.endAt));
  }
  for (const arm of ["one", "two"]) {
    const times = record.runs.filter(r => r.arm === arm).map(r => r.elapsedMs).sort((a, b) => a - b);
    assert.deepEqual(record.summary[arm], { minMs: times[0], medianMs: times[2], maxMs: times[4] });
  }
});

test("the split comparison retains the edited base, learned placements and decoded archive proofs", async () => {
  const record = JSON.parse(await readFile(new URL("../demos/cluster/results/groups-split-2026-12-12.json", import.meta.url)));
  const providers = Object.keys(record.providers);
  assert.equal(new Set(Object.values(record.providers)).size, 2);
  const [initial, repeat, edited] = record.captures;
  assert.deepEqual(record.captures.map(run => run.workspaceEditCount), [0, 0, 1]);
  assert.equal(initial.workspaceSha256, repeat.workspaceSha256);
  assert.notEqual(edited.workspaceSha256, initial.workspaceSha256);
  assert.equal(record.workspaceSha256, edited.workspaceSha256);
  assert.equal(edited.beforeSha256, hash("updated"));
  assert.equal(new Set(record.captures.map(run => run.filesSha256)).size, 1);
  assert.deepEqual(record.expected, Object.fromEntries(createGroupsFixture(providers).expected));
  assert.equal(Object.keys(record.archives).length, 4);
  for (const [key, proof] of Object.entries(record.archives)) {
    assert.equal(realDecoders.get(key), "gzip");
    assert.equal(proof.decodedSha256, realExpected.get(key));
    assert.match(proof.sha256, /^[0-9a-f]{64}$/);
    assert.ok(proof.bytes > 0);
  }
  assert.deepEqual(record.runs.map(run => [run.round, run.arm]), [1, 2, 3, 4, 5].flatMap(round =>
    (round % 2 ? ["one", "two"] : ["two", "one"]).map(arm => [round, arm])));
  const boots = record.captures.flatMap(run => run.bootIds);
  for (const arm of ["one", "two"]) {
    const hosts = arm === "one" ? providers.slice(0, 1) : providers;
    const warm = record.warmups.find(run => run.arm === arm);
    const groups = Object.entries(warm.jobs).map(([id, job]) => ({ id, observation: {
      status: 0, durationMs: job.workMs, setupMs: job.setupMs }, guest: { workCpuSeconds: job.cpuSeconds } }));
    const history = [{ ok: true, errors: [], groups, receipts: { published: true,
      groups: groups.map(({ id }) => ({ id, outcome: { status: "done", exitCode: 0 } })) } }];
    const runs = record.runs.filter(run => run.arm === arm);
    for (const run of [warm, ...runs]) {
      const fixture = createGroupsFixture(hosts, false, "snapshot", 2, run === warm ? [] : history);
      assert.equal(run.proofs, fixture.expected.size);
      assert.equal(run.probe.sampleCount, realProbeSamples);
      assert.deepEqual(Object.keys(run.jobs), fixture.plan.groups.map(group => group.id));
      for (const group of fixture.plan.groups) {
        const job = run.jobs[group.id];
        assert.equal(job.host, group.provider);
        boots.push(job.bootId);
      }
      for (const family of ["pigz", "gzip"]) {
        const parts = [run.jobs[family + "-0"], run.jobs[family + "-1"]];
        assert.deepEqual(new Set(parts.map(part => part.host)), new Set(hosts));
        if (arm === "two") assert.ok(Math.max(...parts.map(part => part.workAt)) < Math.min(...parts.map(part => part.endAt)));
      }
    }
    const times = runs.map(run => run.elapsedMs).sort((a, b) => a - b);
    const assembly = runs.map(run => run.assemblyMs).sort((a, b) => a - b);
    assert.deepEqual(record.summary[arm], { minMs: times[0], medianMs: times[2], maxMs: times[4], assemblyMedianMs: assembly[2] });
  }
  assert.equal(new Set(boots).size, 126);
});
