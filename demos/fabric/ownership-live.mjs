// Check the fabric ownership learner against a live native pager on one Linux
// host: both endpoints run here over the unix transport. Boots twice with the
// same SQLite model so the second boot must restore the first boot's weights.
//   node demos/fabric/ownership-live.mjs [dist/node/mf-manifest.json]
// Needs userfaultfd and the pager addon built by scripts/build-native.mjs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "../../federation/node.mjs";

const [first, directory] = process.argv.slice(2);
const role = first === "secondary" ? "secondary" : "primary";
const source = (role === "primary" ? first : process.env.FABRIC_MANIFEST) ?? "dist/node/mf-manifest.json";
const entry = URL.canParse(source) ? source : pathToFileURL(resolve(source)).href;
const federation = createInstance({ name: `ownership_${role}`, plugins: [nodeRemotes()],
  remotes: [{ name: "unkernel_remote", entry, type: "script" }] });
const machine = await federation.loadRemote("unkernel_remote/machine");
const observe = process.env.FABRIC_TRIAL_OBSERVE_ONLY === "1";
const policy = { ownership: "logistic", predictor: "off", ...(observe && { speculativeOwnership: false }) };
const log = message => process.stderr.write(`[${role}] ${message}\n`);

if (role === "secondary") {
  const result = await machine.join({ fabric: { transport: { kind: "unix", directory }, policy, maxMemoryMiB: 1024, log } });
  process.stdout.write(`${JSON.stringify({ transport: result.transport.kind, writeFaults: result.stats.writeFaults })}\n`);
  process.exit(0);
}

const { createOwnershipModel } = await federation.loadRemote("unkernel_remote/ownershipModel");
const work = await mkdtemp(join(tmpdir(), "uk-ownership-"));
const modelPath = join(work, "page.model");
// Shells on both hosts' vCPUs write the same tmpfs pages, so pages migrate.
const contend = "for i in 1 2 3 4 5 6; do (n=0; while [ $n -lt 40 ]; do dd if=/dev/zero of=/tmp/shared bs=64k count=64 conv=notrunc 2>/dev/null; n=$((n+1)); done) & done; wait; md5sum /tmp/shared";
const pages = Array.from({ length: 64 }, (_, i) => ({ page: i * 977 + 13, score: (i % 9) - 3 }));
const report = [];

async function boot(run) {
  const peerDirectory = join(work, `peer${run}`);
  await mkdir(peerDirectory, { mode: 0o700 });
  const secondary = spawn(process.execPath, [new URL(import.meta.url).pathname, "secondary", peerDirectory],
    { env: { ...process.env, FABRIC_MANIFEST: entry }, stdio: ["ignore", "pipe", "inherit"] });
  let secondaryOut = "";
  secondary.stdout.on("data", chunk => { secondaryOut += chunk; });
  const started = performance.now();
  const vm = await machine.boot({ cpus: 4, memoryMiB: 512, fabric: {
    transport: { kind: "unix", directory: peerDirectory }, policy, primaryCpus: 2, modelPath, log } });
  try {
    const bootMs = Math.round(performance.now() - started);
    const ownership = vm.fabric.ownership;
    assert.equal(ownership.policy, "logistic");
    assert.equal(ownership.learning, true);
    const atBoot = Float32Array.from(ownership.weights());
    assert.equal(atBoot.length, 1307);
    assert.ok(atBoot.every(Number.isFinite));
    // What the pager started from, before boot trained it: zero or restored.
    const atAttach = Float32Array.from(ownership.weights({ atBoot: true }));
    const { stdout } = await vm.exec("sh", ["-c", contend]);
    const stats = await vm.fabric.stats();
    if (observe) {
      assert.equal(stats.primary.ownershipPredictions + stats.secondary.ownershipPredictions, 0);
      assert.ok(stats.primary.ownershipAudited + stats.secondary.ownershipAudited > 0, "no eligible reads observed");
    }
    // The pager thread keeps training while the guest runs. open() snapshots
    // synchronously, so bracket it with two snapshots in the same tick and
    // retry until they agree.
    let settled, opening;
    for (let attempt = 0; attempt < 100 && !settled; attempt++) {
      const before = Float32Array.from(ownership.weights());
      const candidate = ownership.open({ device: null });
      const after = Float32Array.from(ownership.weights());
      if (before.every((v, i) => v === after[i])) [settled, opening] = [before, candidate];
      else await (await candidate).dispose();
    }
    assert.ok(settled, "ownership weights changed across every open()");
    const fromFabric = await opening;
    const reference = await createOwnershipModel({ device: null, weights: settled });
    try {
      assert.deepEqual(await fromFabric.exportWeights(), settled);
      assert.deepEqual(await fromFabric.predict(pages), await reference.predict(pages));
    } finally {
      await Promise.all([fromFabric.dispose(), reference.dispose()]);
    }
    const moved = settled.reduce((n, v, i) => n + (v !== atBoot[i]), 0);
    report.push({ run, bootMs, model: { ...ownership.model }, nonzeroAtBoot: atBoot.reduce((n, v) => n + (v !== 0), 0),
      movedDuringWorkload: moved, bias: settled[0], scoreWeight: settled[1], md5: stdout.trim().split(/\s+/)[0],
      writeFaults: { primary: stats.primary.writeFaults, secondary: stats.secondary.writeFaults },
      trainingCountAtAttach: stats.primary.ownershipMlTrainingCount - stats.primary.ownershipMlEvaluated });
    return { atBoot, atAttach, settled, trainingCountBeforeSnapshot: stats.primary.ownershipMlTrainingCount, trainingCountAtAttach: report.at(-1).trainingCountAtAttach };
  } finally {
    await vm.stop();
    await once(secondary, "exit");
    report.at(-1) && (report.at(-1).secondary = JSON.parse(secondaryOut.trim() || "null"));
  }
}

// The v3 trailer stores the uint64 training count and 1307 float32 weights before the CRC32.
function storedOwnership(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const bytes = Buffer.from(db.prepare("SELECT p FROM model WHERE id=1").get().p);
    assert.equal(bytes.readUInt32LE(4), 3, "saved model has no ownership head");
    assert.equal(bytes.readUInt32LE(8), 2, "expected a standalone ownership checkpoint");
    const end = bytes.length - 4, start = end - 1307 * 4;
    return { trainingCount: Number(bytes.readBigUInt64LE(start - 8)),
      weights: new Float32Array(bytes.buffer.slice(bytes.byteOffset + start, bytes.byteOffset + end)) };
  } finally {
    db.close();
  }
}

try {
  const one = await boot(1);
  assert.ok(one.atAttach.every(v => v === 0), "a cold pager did not start from zero weights");
  assert.equal(one.trainingCountAtAttach, 0);
  assert.ok(report[0].movedDuringWorkload > 0, "the live pager learned nothing from the workload");
  const saved = storedOwnership(modelPath);
  assert.ok(saved.trainingCount > 0);
  const drift = saved.weights.map((v, i) => Math.abs(v - one.settled[i]));
  const laterUpdates = saved.trainingCount - one.trainingCountBeforeSnapshot;
  assert.ok(laterUpdates >= 0);
  // Each labelled outcome moves any classifier coefficient by at most the SGD rate.
  assert.ok(Math.max(...drift.subarray(0, 1179)) <= laterUpdates * 0.03001);
  const two = await boot(2);
  assert.equal(report[1].model.restored, true, "second boot did not restore the SQLite model");
  // Exact warm restart: the second pager starts from the saved bits and count.
  assert.deepEqual(two.atAttach, saved.weights, "restored ownership weights differ from the checkpoint");
  assert.equal(two.trainingCountAtAttach, saved.trainingCount, "restored training count differs from the checkpoint");
  report.push({ savedTrainingCount: saved.trainingCount, savedWeightsChangedSinceSnapshot: drift.filter(Boolean).length,
    savedMaxDriftFromSnapshot: Math.max(...drift), restoredWeightsExact: true, restoredTrainingCountExact: true });
  for (const row of report) console.log(JSON.stringify(row));
  console.log("ownership-live: ok");
} finally {
  await rm(work, { recursive: true, force: true });
}
process.exit(0);
