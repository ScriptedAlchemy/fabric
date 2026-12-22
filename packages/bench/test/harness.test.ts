import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { formatReport, networkFor, runBenchmark, validateRecord, writeRecord } from "../src/index.ts";
import { median } from "../src/derive.ts";
import { portableBenchmark } from "../src/local.ts";
import { browserProvider } from "../src/browser.ts";
import { readLocalMachineIdentity } from "../src/machine-identity.ts";
import { fleetBenchmark, formatFleetReport } from "../src/fleet.ts";
import type { Benchmark, Fabric, Job, JobResult, Measure, Provider } from "../src/index.ts";

const digest = "a".repeat(64);
const differentDigest = "b".repeat(64);
const image = "c".repeat(64);
const provider: Provider = {
  name: "one",
  identity: { id: "machine-1", platform: "test-os", architecture: "arm64", hardwareModel: "test host", cores: 8 },
  load: { loadAverage: [1, 2, 3], busiest: ["cc"] },
  backends: ["wasm", "native-vm", "other"],
};
const job: Job = { command: "test", provider: "one", backend: "wasm" };
const result = (job: Job, stdout = digest + "\n"): JobResult => ({
  backend: job.backend, imageSha256: image, stdout, stderr: "", exitCode: 0,
});
const adapter: Fabric = { async listProviders() { return [provider]; }, async runJob(job) { return result(job); } };
const bench: Benchmark<string, void> = {
  mode: "local",
  arms: ["wasm", "native-vm"],
  scope: "One test host",
  method: ["Execute the test command"],
  doesNotShow: ["Network costs"],
  async prepare() {},
  async run(arm, _, measure) { await measure({ work: "hash", job: { ...job, backend: arm } }); },
};

test("median stays finite at both ends of the number range", () => {
  assert.equal(median([-Number.MAX_VALUE, Number.MAX_VALUE]), 0);
  assert.equal(median([Number.MAX_VALUE, Number.MAX_VALUE]), Number.MAX_VALUE);
});

test("the browser records the same machine identity as the local benchmark", {
  skip: !["darwin", "linux"].includes(process.platform),
}, async () => {
  assert.deepEqual((await browserProvider(true)).identity, await readLocalMachineIdentity());
});

test("requires a final sha256 line for non-empty work", async () => {
  for (const stdout of [
    "no digest", `${digest} file\n`, `${digest}\ntrailer\n`, `${digest}\n\n`,
    createHash("sha256").digest("hex") + "\n",
  ]) {
    const record = await runBenchmark(bench, { ...adapter, async runJob(job) { return result(job, stdout); } }, 1);
    assert.ok(record.runs.every(run => run.status === "failed" && /output.*sha256/i.test(run.reason)));
    assert.deepEqual(record.summary, []);
    assert.deepEqual(record.kernels, [image]);
  }
});

test("the same work cannot disagree across arms or rounds", async () => {
  let calls = 0;
  const record = await runBenchmark(bench, {
    ...adapter,
    async runJob(job) { return result(job, `guest log\r\n${++calls === 1 ? digest : differentDigest}\r\n`); },
  }, 2);
  assert.deepEqual(record.runs.map(run => run.status), ["passed", "failed", "failed", "failed"]);
  const last = record.runs.at(-1);
  assert.equal(last?.status, "failed");
  assert.match(last.reason, /round 2, arm wasm, work hash and round 1, arm wasm, work hash disagree/);
  assert.deepEqual(validateRecord(record), []);
});

test("rotates arm order in each round and prepares once before timing", async () => {
  const observed: string[] = [];
  const record = await runBenchmark({
    ...bench,
    arms: ["wasm", "native-vm", "other"],
    async prepare() { observed.push("prepare"); },
  }, {
    ...adapter,
    async runJob(job) { observed.push(job.backend); return result(job); },
  }, 4);
  const expected = ["wasm", "native-vm", "other", "native-vm", "other", "wasm",
    "other", "wasm", "native-vm", "wasm", "native-vm", "other"];
  assert.deepEqual(observed, ["prepare", ...expected]);
  assert.deepEqual(record.runs.map(run => run.arm), expected);
  assert.deepEqual(record.runs.map(run => run.round), [1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4]);
});

test("records every failure and every skip with a reason", async () => {
  let jobs = 0;
  const record = await runBenchmark({
    ...bench,
    unavailable: arm => arm === "native-vm" ? "No usable hypervisor" : undefined,
  }, {
    ...adapter,
    async runJob(job) {
      if (++jobs === 1) throw new Error("Lost the worker");
      return { ...result(job), exitCode: 7, stderr: "fixture vanished" };
    },
  }, 2);
  assert.deepEqual(record.runs.map(run => run.status), ["failed", "skipped", "skipped", "failed"]);
  assert.deepEqual(record.runs.map(run => "reason" in run && run.reason),
    ["Lost the worker", "No usable hypervisor", "No usable hypervisor", "Job exited with 7: fixture vanished"]);
  assert.deepEqual(record.summary, []);
  assert.deepEqual(record.kernels, [image]);
  assert.match(formatReport(record), /Round 1: skipped — No usable hypervisor/);
});

test("refuses a provider/backend mismatch and an image change", async () => {
  let calls = 0;
  const record = await runBenchmark(bench, {
    ...adapter,
    async runJob(job) {
      const count = ++calls;
      return { ...result(job), backend: count === 2 ? "other" : job.backend, imageSha256: count === 4 ? digest : image };
    },
  }, 2);
  const mismatch = record.runs[1];
  assert.equal(mismatch?.status, "failed");
  assert.equal(mismatch.phases[0]?.jobs[0]?.receipt?.backend, "other");
  assert.match(mismatch.reason, /Requested native-vm, ran other/);
  const changed = record.runs[3];
  assert.equal(changed?.status, "failed");
  assert.match(changed.reason, /one\/wasm image changed/);
});

test("a caught digest error still fails the arm", async () => {
  const record = await runBenchmark({
    ...bench,
    async run(_, __, measure) {
      await assert.rejects(measure({ work: "hash", job }), /sha256/);
    },
  }, { ...adapter, async runJob(job) { return result(job, "bad"); } }, 1);
  assert.ok(record.runs.every(run => run.status === "failed" && /sha256/.test(run.reason)));
});

test("a skipped, failed or unawaited phase cannot hide background jobs", async () => {
  let completed = 0;
  const record = await runBenchmark({
    ...bench,
    async run(arm, _, measure) {
      assert.equal(completed, arm === "wasm" ? 0 : 1);
      void measure({ work: "hash", job });
      if (arm === "wasm") throw new Error("After starting the phase");
    },
  }, {
    ...adapter,
    async runJob(job) { await delay(5); completed++; return result(job); },
  }, 1);
  assert.equal(completed, 2);
  assert.deepEqual(record.runs.map(run => "reason" in run && run.reason), [
    "After starting the phase", "Benchmark returned while a timed phase was still running",
  ]);
});

test("measures around the job, timestamps lifecycle events, and derives the even-sample median", async () => {
  const record = await runBenchmark(bench, {
    ...adapter,
    async runJob(job, observe) {
      observe("boot");
      await delay(5);
      observe("booted");
      observe("exec");
      await delay(10);
      observe("stop");
      return result(job);
    },
  }, 2);
  for (const phase of record.summary) {
    const [a, b] = phase.ms.values;
    assert.ok(a !== undefined && b !== undefined && a > 10 && b > 10);
    assert.equal(phase.ms.count, 2);
    assert.equal(phase.ms.medianMs, Math.min(a, b) + Math.abs(a - b) / 2);
    assert.ok(phase.bootMs?.values.every(n => n >= 1));
    assert.ok(phase.execMs?.values.every(n => n > 5));
  }
  assert.match(formatReport(record), /median of 2/);
  assert.match(formatReport(await runBenchmark(bench, adapter, 1)), /\(1 run\)/);
  assert.doesNotMatch(formatReport(await runBenchmark(bench, adapter, 1)), /median/);
});

test("batch proof is indexed by input order and retains each job receipt", async () => {
  const record = await runBenchmark({
    ...bench,
    async run(_, __, measure) {
      await measure({ work: "queue", job: [job, { ...job, command: "second" }] });
    },
  }, {
    ...adapter,
    async runJob(job) {
      if (job.command === "test") { await delay(5); return result(job); }
      return result(job, differentDigest);
    },
  }, 1);
  const run = record.runs[0];
  assert.equal(run?.status, "passed");
  assert.deepEqual(run.phases[0]?.jobs.map(job => job.sha256), [digest, differentDigest]);
  assert.equal(run.phases[0]?.sha256, createHash("sha256").update(digest + "\n" + differentDigest).digest("hex"));
  assert.equal(run.phases[0]?.jobs[0]?.receipt?.imageSha256, image);
});

test("native process receipts identify the toolchain while guest receipts require images", async () => {
  const toolchain = { node: "24.23.0", tsc: "7.0.2" };
  const native = await runBenchmark({ ...bench, mode: "workspace", arms: ["process"] }, {
    async listProviders() { return [{ ...provider, backends: ["process"] }]; },
    async runJob() { return { backend: "process", toolchain, exitCode: 0, stdout: digest + "\n", stderr: "" }; },
  }, 1);
  assert.deepEqual(native.kernels, []);
  assert.equal(native.runs[0]?.status, "passed");
  const run = native.runs[0];
  assert.ok(run?.status === "passed");
  assert.deepEqual(run.phases[0]?.jobs[0]?.receipt, { backend: "process", toolchain, exitCode: 0 });
  const phase = run.phases[0]!;
  const attempt = phase.jobs[0]!;
  const withReceipt = (value: unknown) => ({
    ...native, runs: [{ ...run, phases: [{ ...phase, jobs: [{ ...attempt, receipt: value }] }] }],
  });
  assert.match(validateRecord(withReceipt({ backend: "process", exitCode: 0, toolchain: { node: toolchain.node } })).join("\n"), /toolchain/);
  assert.deepEqual(validateRecord(withReceipt({ backend: "process", exitCode: 0 })), []);
  const unversioned = await runBenchmark({ ...bench, mode: "workspace", arms: ["process"] }, {
    async listProviders() { return [{ ...provider, backends: ["process"] }]; },
    async runJob() { return { backend: "process", exitCode: 0, stdout: digest + "\n", stderr: "" }; },
  }, 1);
  assert.equal(unversioned.runs[0]?.status, "failed");
  const guest = await runBenchmark(bench, {
    ...adapter,
    async runJob(job) { return { backend: job.backend, exitCode: 0, stdout: digest + "\n", stderr: "" }; },
  }, 1);
  assert.ok(guest.runs.every(run => run.status === "failed" && /invalid job receipt/.test(run.reason)));
});

test("network follows machine identity and report states where numbers ran", async () => {
  const one = await runBenchmark(bench, adapter, 1);
  assert.equal(one.network, "none");
  assert.match(formatReport(one), /Does not show\n  - Network costs\nWhere it ran \(none\)/);
  assert.match(formatReport(one), /test-os\/arm64, test host, 8 cores, ID machine-1; load 1\.00, 2\.00, 3\.00\n    busiest other processes: cc/);
  const socket = await runBenchmark(bench, {
    ...adapter, async listProviders() { return [provider, { ...provider, name: "other-port" }]; },
  }, 1);
  assert.equal(socket.network, "local-socket");
  assert.match(formatReport(socket), /LOCAL-SOCKET MEASUREMENT — NOT A HARDWARE RESULT/);
  const otherHost = { ...provider, name: "other-host", identity: { ...provider.identity, id: "machine-2" } };
  const distinct = await runBenchmark(bench, { ...adapter, async listProviders() { return [provider, otherHost]; } }, 1);
  assert.equal(distinct.network, "hardware");
  const mixed = await runBenchmark(bench, {
    ...adapter, async listProviders() { return [provider, otherHost, { ...provider, name: "socket" }]; },
  }, 1);
  assert.equal(mixed.network, "hardware");
  assert.doesNotMatch(formatReport(mixed), /LOCAL-SOCKET MEASUREMENT/);
  assert.deepEqual(validateRecord(mixed), []);
  assert.match(validateRecord({ ...mixed, network: "local-socket" }).join("\n"), /provider identities/);
  assert.equal(networkFor([provider, otherHost, { ...provider, name: "socket" }], "none"), "hardware");
});

test("validates independent defects in the record", async () => {
  const record = await runBenchmark(bench, adapter, 2);
  const problems = validateRecord({
    ...record, scope: "", method: [], network: "hardware", doesNotShow: [], kernels: [], summary: [],
    runs: [...record.runs].reverse(),
  });
  for (const label of ["scope", "method", "network", "doesNotShow", "kernels", "summary", "alternating"]) {
    assert.ok(problems.some(problem => problem.includes(label)), label);
  }
  assert.match(validateRecord({ ...record, network: "wireless" }).join("\n"), /invalid network/);
  assert.match(validateRecord({ ...record, providers: [{ ...provider, identity: { ...provider.identity, id: "" } }] }).join("\n"), /host identity/);
  assert.match(validateRecord({ ...record, runs: record.runs.slice(0, -1) }).join("\n"), /every arm/);
});

test("rejects malformed receipts and fabricated phase proofs", async () => {
  const record = await runBenchmark(bench, adapter, 1);
  const run = record.runs[0];
  assert.equal(run?.status, "passed");
  const phase = run.phases[0];
  assert.ok(phase);
  assert.match(validateRecord({ ...record, runs: [{ ...run, phases: [{ ...phase, sha256: differentDigest }] }, record.runs[1]] }).join("\n"), /sha256 does not match/);
  assert.match(validateRecord({ ...record, runs: [{ ...run, phases: [{ ...phase, jobs: [{ ...phase.jobs[0], receipt: null }] }] }, record.runs[1]] }).join("\n"), /image receipt/);
});

test("requires a positive round count and non-empty named limitations", async () => {
  await assert.rejects(runBenchmark(bench, adapter, 0), /Rounds/);
  await assert.rejects(runBenchmark({ ...bench, doesNotShow: [""] }, adapter, 1), /doesNotShow/);
  await assert.rejects(runBenchmark({ ...bench, arms: ["wasm", "wasm"] }, adapter, 1), /distinct/);
});

test("publishes distinct files for the same timestamp and leaves no staging", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-bench-"));
  try {
    const record = await runBenchmark(bench, adapter, 1);
    const [first, second] = await Promise.all([writeRecord(record, directory), writeRecord(record, directory)]);
    assert.notEqual(first, second);
    for (const path of [first, second]) assert.deepEqual(JSON.parse(await readFile(path, "utf8")), record);
    assert.equal((await readdir(directory)).length, 2);
    assert.ok((await readdir(directory)).every(file => file.endsWith(".json")));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the portable arm records Wasm only", async () => {
  const record = await runBenchmark(portableBenchmark(), adapter, 1);
  assert.equal(record.mode, "portable");
  assert.deepEqual(record.arms, ["wasm"]);
  assert.deepEqual(record.runs.map(run => run.arm), ["wasm"]);
  assert.ok(record.runs.every(run => run.status === "passed"));
  assert.equal(record.network, "none");
  assert.deepEqual(validateRecord(record), []);
});

test("fleet measures 24 pinned and unpinned jobs with actual providers and expected digests", async () => {
  const peer = { ...provider, name: "two" };
  const benchmark = fleetBenchmark("one", "over fixture sockets", "fabric bench fleet --local-providers 2");
  const fleet: Fabric = {
    ...adapter,
    async listProviders() { return [provider, peer]; },
    async runFleet(jobs) {
      assert.equal(jobs.length, 24);
      assert.deepEqual(new Set(jobs.map(job => job.cpus)), new Set([1, 2]));
      assert.equal(new Set(jobs.map(job => job.expectedSha256)).size, 24);
      return jobs.map((job, index) => {
        const provider = job.provider ?? (index % 2 ? "two" : "one");
        return { provider, ms: index, guestEvents: { bootedMs: index, stoppedMs: index + 10 },
          result: result({ ...job, provider }, job.expectedSha256 + "\n") };
      });
    },
  };
  const record = await runBenchmark(benchmark, fleet, 3);
  assert.deepEqual(record.runs.map(run => run.arm), ["one", "all", "all", "one", "one", "all"]);
  for (const run of record.runs) {
    assert.equal(run.status, "passed");
    const [phase] = run.phases;
    assert.ok(phase);
    assert.deepEqual(new Set(phase.jobs.map(job => job.provider)), new Set(run.arm === "one" ? ["one"] : ["one", "two"]));
    assert.deepEqual(phase.jobs[0]?.guestEvents, { bootedMs: 0, stoppedMs: 10 });
  }
  assert.match(formatFleetReport(record), /LOCAL-SOCKET MEASUREMENT/);
  assert.deepEqual(validateRecord(record), []);
  const reversed = structuredClone(record);
  const first = reversed.runs[0];
  assert.ok(first?.status === "passed" && first.phases[0]?.jobs[0]?.guestEvents);
  Object.assign(first.phases[0].jobs[0].guestEvents, { bootedMs: 20 });
  assert.match(validateRecord(reversed).join("\n"), /timing/);
  const wrong = await runBenchmark(benchmark, { ...fleet, async runFleet(jobs) {
    const runs = await fleet.runFleet!(jobs);
    return runs.map((job, index) => index === 2 ? { provider: job.provider, ms: job.ms, result: result({ ...jobs[index]!, provider: "one" }) } : job);
  } }, 1);
  assert.ok(wrong.runs.every(run => run.status === "failed" && /Expected job digest/.test(run.reason)));
  const queued = await runBenchmark(benchmark, { ...fleet, async runFleet(jobs) {
    const runs = await fleet.runFleet!(jobs);
    return runs.map((job, index) => index === 2 ? { provider: null, ms: 2, error: "unplaced" } : job);
  } }, 1);
  assert.deepEqual(validateRecord(queued), []);
  assert.ok(queued.runs.every(run => run.status === "failed" && run.reason === "unplaced"));
});

test("fleet can request native-VM guests and fails a Wasm receipt", async () => {
  const native = { ...provider, backends: ["wasm", "native-vm"] };
  const peer = { ...native, name: "two" };
  const benchmark = fleetBenchmark("one", "over fixture sockets", "fabric bench fleet --backend native-vm", "native-vm");
  assert.match(benchmark.scope, /native-VM jobs/);
  assert.ok(benchmark.doesNotShow.includes("Wasm performance."));
  const fleet = (ran: string): Fabric => ({
    ...adapter,
    async listProviders() { return [native, peer]; },
    async runFleet(jobs) {
      assert.ok(jobs.every(job => job.backend === "native-vm"));
      return jobs.map((job, index) => {
        const provider = job.provider ?? (index % 2 ? "two" : "one");
        return { provider, ms: index, result: result({ ...job, backend: ran, provider }, job.expectedSha256 + "\n") };
      });
    },
  });
  const record = await runBenchmark(benchmark, fleet("native-vm"), 1);
  assert.ok(record.runs.every(run => run.status === "passed"));
  assert.ok(record.runs.every(run => run.phases.every(phase => phase.jobs.every(job => job.backend === "native-vm"))));
  assert.deepEqual(validateRecord(record), []);
  const fallback = await runBenchmark(benchmark, fleet("wasm"), 1);
  assert.ok(fallback.runs.every(run => run.status === "failed" && /Requested native-vm, ran wasm/.test(run.reason)));
});

test("benchmark authors must supply a nonempty limitations tuple", () => {
  // @ts-expect-error A benchmark must describe what its measurements omit.
  const noLimitations: Benchmark<string, void> = { ...bench, doesNotShow: [] };
  assert.equal(noLimitations.doesNotShow.length, 0);
  // @ts-expect-error A phase has at least one job.
  const noJobs: Parameters<Measure>[0] = { work: "empty", job: [] };
  assert.deepEqual(noJobs.job, []);
});

test("the command's exit status says whether every arm passed", async () => {
  const { exitStatusFor } = await import("../src/index.ts");
  const passed = await runBenchmark(bench, adapter, 1);
  assert.equal(exitStatusFor(passed), 0);
  const skipped = await runBenchmark({ ...bench, unavailable: arm => arm === "native-vm" ? "No usable hypervisor" : undefined }, adapter, 1);
  assert.equal(exitStatusFor(skipped), 3);
  const failed = await runBenchmark({ ...bench, unavailable: arm => arm === "native-vm" ? "No usable hypervisor" : undefined },
    { ...adapter, async runJob(job) { return { ...result(job), exitCode: 7, stderr: "broken" }; } }, 1);
  assert.equal(exitStatusFor(failed), 1);
});
