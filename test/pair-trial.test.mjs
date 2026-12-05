import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkSparkGuest, isSparkPair, sparkHostTrialCpus, sparkTrialShape } from "../lab/demos/fabric/spark-cpus.mjs";

const launcher = fileURLToPath(new URL("../lab/scripts/fabric-launch.mjs", import.meta.url));

test("physical Spark trials require 40 vCPUs with 20 per host", () => {
  assert.deepEqual(sparkTrialShape({}), { cpus: 40, primaryCpus: 20 });
  assert.equal(sparkHostTrialCpus(), 20);
  assert.throws(() => sparkHostTrialCpus(10), /20 CPUs each/);
  for (const [cpus, primaryCpus] of [[4, 2], [20, 10], [40, 21], [39, 20], [40, null]]) {
    assert.throws(() => sparkTrialShape({ cpus, primaryCpus }), /40 vCPUs/);
  }
});

test("identify two different Sparks using product data or the existing host names", () => {
  const a = { host: "machine-a", platform: "linux-arm64", hardwareModel: "NVIDIA DGX Spark" };
  const b = { host: "machine-b", platform: "linux-arm64", hardwareModel: "ASUS Ascent GX10" };
  assert.ok(isSparkPair([a, b]));
  assert.ok(isSparkPair([{ host: "node-beta" }, { host: "node-alpha" }]));
  assert.ok(!isSparkPair([a, { ...b, host: a.host }]));
  assert.ok(!isSparkPair([{ ...a, bootId: "one" }, { ...b, bootId: "one" }]));
  assert.ok(!isSparkPair([a, { name: "spark_b", platform: "darwin-arm64" }]));
  assert.ok(!isSparkPair([a, b, a]));
});

test("verify both the granted host ranges and guest Linux online CPUs", async () => {
  const vm = { fabric: { cpus: { primary: [0, 19], secondary: [20, 39] } }, async exec(file, args) {
    assert.equal(file, "cat");
    assert.deepEqual(args, ["/sys/devices/system/cpu/online"]);
    return { exitCode: 0, stdout: "0-39\n" };
  } };
  assert.equal(await checkSparkGuest(vm), "0-39");
  vm.fabric.cpus.secondary = [20, 38];
  await assert.rejects(checkSparkGuest(vm), /20 vCPUs on each Spark/);
  vm.fabric.cpus.secondary = [20, 39];
  vm.exec = async () => ({ exitCode: 0, stdout: "0-15" });
  await assert.rejects(checkSparkGuest(vm), /must bring all 40/);
});

test("launcher rejects small primary and secondary overrides before starting either Spark", async t => {
  const dir = await mkdtemp(join(tmpdir(), "spark-trial-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wrappers = [];
  for (const host of ["gx10-a", "gx10-b"]) {
    const path = join(dir, host);
    await writeFile(path, '#!/bin/sh\ncase "$1" in *trialHost*) echo \'{"host":"' + host + '","platform":"linux-arm64"}\' ;; *) echo "unexpected remote launch" >&2; exit 7 ;; esac\n', { mode: 0o700 });
    wrappers.push(path);
  }
  const file = join(dir, "spec.json");
  for (const role of ["primary", "secondary"]) {
    await writeFile(file, JSON.stringify({ cpus: 40, primaryCpus: 20, [role]: { cpus: 4, primaryCpus: 2 } }));
    for (const program of ["host.mjs", "guest-pair.mjs", "gzip-page-traffic.mjs", "two-spark-direct-comparison.mjs"]) {
      const run = spawnSync(process.execPath, [launcher, "--spec", file, "--logs", dir, "--program", "lab/demos/fabric/" + program,
        "--primary", wrappers[0], "--secondary", wrappers[1], "--primary-stage", dir, "--secondary-stage", dir], { encoding: "utf8" });
      assert.equal(run.status, 1, run.stderr);
      assert.match(run.stderr, /require exactly 40 vCPUs/);
      assert.doesNotMatch(run.stderr, /unexpected remote launch/);
    }
  }
});
