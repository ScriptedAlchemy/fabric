import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decodeJsonText, parseJobOutcome } from "@fabric/contract";
import { formatFleetReport, runFleetBenchmark } from "@fabric/bench/fleet";
import { validateRecord, writeRecord } from "@fabric/bench";

const image = "a".repeat(64);
const otherImage = "b".repeat(64);
const sha256 = value => createHash("sha256").update(value).digest("hex");
const jobsByHost = (...counts) => counts.map((jobs, index) => ({ hostId: `host-${index + 1}`, jobs }));
const expected = Array.from({ length: 24 }, (_, i) => {
  const payload = Buffer.alloc([1, 8, 24][i % 3] * 1024 * 1024);
  return createHash("sha256").update(`fabric fleet job ${i + 1}\n`).update(payload).digest("hex");
});

async function fleet(t, {
  backend = "wasm", hosts = ["host-1", "host-2"], times = [90, 30, 60, 120],
  place = ({ index }) => index % hosts.length, kernel = () => image, output = index => expected[index],
} = {}) {
  const guestBackend = sha => backend === "wasm" ? { kind: "wasm", cost: "emulated", wasmKernel: sha, jit: false }
    : { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: sha };
  const providers = hosts.map((_, i) => ({
    id: `SHA256:${sha256(String(i))}`, name: `provider-${i + 1}`,
    backends: [guestBackend(image)], limits: { cores: 8 - i, maxGuestMemoryMiB: 1024 },
  }));
  let now = 0;
  let runs = 0;
  t.mock.method(performance, "now", () => now);
  const pool = {
    registry: { async refresh() {}, list: () => providers.map(capabilities => ({ state: "ready", capabilities })) },
    async sampleHost(id) {
      const index = providers.findIndex(provider => provider.id === id);
      assert.notEqual(index, -1);
      return { identity: { id: hosts[index], platform: "linux", architecture: "arm64", hardwareModel: "fixture", cores: 8 },
        loadAverage: [0, 0, 0] };
    },
    async schedule(jobs, { providers: selected }) {
      const run = runs++;
      const one = run % 4 === 0 || run % 4 === 3;
      assert.equal(jobs.length, 24);
      assert.deepEqual([...selected], providers.map(provider => provider.id));
      assert.ok(jobs.every(job => job.backend === backend && job.isolation === "guest"));
      now += times[run];
      return jobs.map((job, index) => {
        assert.deepEqual(job.where, one ? { kind: "provider", id: providers[0].id } : { kind: "any" });
        const target = providers[one ? 0 : place({ index, run })];
        const provider = { id: target.id, name: target.name };
        const receipt = {
          kind: "guest", job: randomUUID(), provider, backend: guestBackend(kernel(target, run)),
          timings: { queuedMs: 0, bootMs: 1, execMs: 1, stopMs: 1 },
          transfers: [], decided: { provider: one ? "pinned" : "first-fit", backend: "pinned" },
          placement: { onlineCpus: job.cpus, cpuList: job.cpus === 1 ? "0" : "0-1", memoryMiB: job.memoryMiB },
        };
        const outcome = parseJobOutcome({ status: "done", exitCode: 0, stdout: output(index, run) + "\n", stderr: "",
          truncated: { stdout: false, stderr: false }, receipt });
        assert.ok(outcome.ok, JSON.stringify(outcome));
        return { index, provider, outcome: outcome.value, refusals: [] };
      });
    },
  };
  return runFleetBenchmark(pool, times.length / 2, "fabric bench fleet fixture", t.signal, backend);
}

for (const backend of ["wasm", "native-vm"]) test(`fleet reports a matched physical-host comparison for ${backend}`, async t => {
  const record = await fleet(t, { backend });
  const { fleetComparison } = record;
  assert.deepEqual(fleetComparison, {
    status: "available", backend, rounds: 2, imageSha256: image, sha256: sha256(expected.join("\n")), speedup: 105 / 45,
    one: { medianMs: 105, hostCount: 1, jobsByHost: jobsByHost(48) },
    all: { medianMs: 45, hostCount: 2, jobsByHost: jobsByHost(24, 24) },
  });
  const report = formatFleetReport(record);
  assert.match(report, /HARDWARE RESULT · 2 matched rounds/);
  assert.match(report, /one median wall time 105\.00 ms on 1 host/);
  assert.match(report, /all median wall time 45\.00 ms on 2 hosts.*host-1 \(24 jobs\), host-2 \(24 jobs\)/);
  assert.match(report, /one\/all median wall time ratio 2\.333×/);
  const directory = await mkdtemp(join(tmpdir(), "fabric-fleet-comparison-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const decoded = decodeJsonText(await readFile(await writeRecord(record, directory), "utf8"));
  assert.ok(decoded.ok, JSON.stringify(decoded.error));
  const saved = decoded.value;
  assert.deepEqual(saved.fleetComparison, fleetComparison);
  assert.deepEqual(validateRecord(saved), []);
});

test("fleet keeps all job evidence when comparison evidence is insufficient", async t => {
  const cases = [
    ["idle in one round", { place: ({ index, run }) => run === 2 ? 0 : index % 2 }, /Round 2 all arm completed no jobs .*host-2/],
    ["different kernel", { kernel: target => target.name === "provider-2" ? otherImage : image }, /different guest backend or kernel image/],
    ["same host aliases", { hosts: ["host-1", "host-1"] }, /fewer than two distinct hosts/],
    ["wrong digest", { output: (index, run) => run === 1 && index === 1 ? expected[0] : expected[index] }, /Expected job digest/],
    ["zero wall time", { times: [90, 0] }, /positive, finite wall time/],
  ];
  for (const [name, options, reason] of cases) await t.test(name, async t => {
    const record = await fleet(t, options);
    assert.ok(record.runs.every(run => run.phases[0]?.jobs.length === 24));
    assert.equal(record.fleetComparison.status, "unavailable");
    assert.match(record.fleetComparison.reason, reason);
    assert.deepEqual(validateRecord(record), []);
    const report = formatFleetReport(record);
    assert.match(report, /Fleet comparison unavailable/);
    assert.doesNotMatch(report, /HARDWARE RESULT ·|median wall time ratio/);
    if (name === "same host aliases") assert.match(report, /LOCAL-SOCKET MEASUREMENT/);
  });
});

test("fleet counts jobs on distinct hosts even when two providers share a host", async t => {
  const record = await fleet(t, { hosts: ["host-1", "host-1", "host-2"], times: [90, 30] });
  assert.equal(record.fleetComparison.status, "available");
  assert.deepEqual(record.fleetComparison.all, { medianMs: 30, hostCount: 2, jobsByHost: jobsByHost(16, 8) });
  assert.equal(record.fleetComparison.speedup, 3);
});

test("fleet recomputes saved comparisons from the complete runs and physical host evidence", async t => {
  const record = await fleet(t);
  const corruptions = [
    ["missing round partner", saved => saved.runs.pop(), /uniquely matched pair/],
    ["duplicated round partner", saved => { saved.runs[2] = saved.runs[1]; }, /uniquely matched pair/],
    ["infinite time", saved => { saved.runs[1].phases[0].ms = Infinity; }, /positive, finite wall time/, /timing/],
    ["unpinned baseline", saved => { saved.runs[0].phases[0].jobs[0].provider = "provider-2"; }, /every job on provider-1/],
    ["idle host", saved => { for (const job of saved.runs[1].phases[0].jobs) job.provider = "provider-1"; }, /no jobs on selected host/],
    ["aliased host", saved => { saved.providers[1].identity.id = saved.providers[0].identity.id; }, /fewer than two distinct hosts/],
    ["different backend", saved => {
      const job = saved.runs[1].phases[0].jobs[1];
      saved.providers[1].backends.push("native-vm");
      job.backend = job.receipt.backend = "native-vm";
    }, /different guest backend or kernel image/],
    ["different kernel", saved => {
      saved.kernels.push(otherImage);
      for (const run of saved.runs) for (const job of run.phases[0].jobs) {
        if (job.provider === "provider-2") job.receipt.imageSha256 = otherImage;
      }
    }, /different guest backend or kernel image/],
    ["wrong job order even with agreeing proofs", saved => {
      for (const { phases: [phase] } of saved.runs) {
        const [first, second] = phase.jobs;
        [first.sha256, second.sha256] = [second.sha256, first.sha256];
        phase.sha256 = sha256(phase.jobs.map(job => job.sha256).join("\n"));
      }
    }, /job 1 has the wrong digest/],
  ];
  for (const [name, alter, reason, validation = /do not reproduce fleetComparison/] of corruptions) {
    const saved = structuredClone(record);
    alter(saved);
    assert.match(validateRecord(saved).join("\n"), validation, name);
    assert.match(formatFleetReport(saved), reason, name);
    assert.doesNotMatch(formatFleetReport(saved), /HARDWARE RESULT ·|median wall time ratio/, name);
  }
  const forged = { ...record, fleetComparison: { ...record.fleetComparison, speedup: 200 } };
  assert.match(validateRecord(forged).join("\n"), /do not reproduce fleetComparison/);
  const historical = { ...record };
  delete historical.fleetComparison;
  assert.deepEqual(validateRecord(historical), []);
  assert.match(formatFleetReport(historical), /median wall time ratio 2\.333×/);
});
