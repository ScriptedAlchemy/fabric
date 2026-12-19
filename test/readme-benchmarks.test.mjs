import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const script = "scripts/readme-benchmarks.mjs";
const results = "demos/cluster/results";

function generate(checkout, cwd) {
  const result = spawnSync(process.execPath, [join(checkout, script)], { cwd, encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}

test("the README Numbers table matches the generator from an empty directory", t => {
  const cwd = mkdtempSync(join(tmpdir(), "fabric-readme-benchmarks-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const readme = readFileSync(new URL("README.md", root), "utf8");
  const section = readme.split(/^## Numbers\n/m)[1]?.split(/^## /m)[0];
  const table = section?.match(/^\| .*$(?:\n\| .*$)*/m)?.[0];
  assert.ok(table, "README Numbers table");
  const result = generate(fileURLToPath(root), cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, table + "\n", "Regenerate with node " + script);
});

test("the README benchmark generator uses measured runs and rejects incomplete evidence", async t => {
  const checkout = mkdtempSync(join(tmpdir(), "fabric-readme-benchmarks-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  mkdirSync(join(checkout, "scripts"));
  cpSync(new URL(script, root), join(checkout, script));
  const developer = "span-developer-day-2026-12-13.json";
  const batch = "batch-native-vm-arm-2026-12-06.json";
  const hash = "span-automatic-scaling-2026-12-13.json";
  const split = "groups-split-2026-12-12.json";
  const paired = "groups-paired-gb10-2026-12-13.json";
  mkdirSync(join(checkout, results), { recursive: true });
  for (const file of [developer, batch, hash, split, paired]) {
    cpSync(new URL(results + "/" + file, root), join(checkout, results, file));
  }
  const cases = [
    ["a raw GX10 time changes a cell, while summary and Acer times do not", developer, record => {
      record.runs.find(run => run.name === "m-two-b").wallSeconds = 250;
      record.runs.find(run => run.name === "m-two-a").wallSeconds = 1;
      record.summary.twoGx10WallSeconds = [1, 2];
    }, /\| 250 s and 279 s \|/],
    ["a failed developer run", developer, record => {
      record.runs.find(run => run.name === "m-two-b").exit = 1;
    }, null, "m-two-b needs a successful build and all 1,576 passing tests"],
    ["date commands on the second GX10 without the build", developer, record => {
      const run = record.runs.find(run => run.name === "m-two-b");
      run.placed = run.placed.filter(process => process.argv0 === "date");
    }, null, "m-two-b needs a successful build on the second machine"],
    ["a missing measured hash round", hash, record => {
      record.samples = record.samples.filter(([round, guests]) => round !== 2 || guests !== 2);
    }, null, "two machine arm, round 2 must have exactly one measured sample"],
    ["all hash workers on the first guest", hash, record => {
      record.samples.find(([round, guests]) => round === 2 && guests === 2)[4] = [80, 0];
    }, null, "two machine arm, round 2 needs 80 verified workers and CPU work on every guest"],
    ["a hash record without its output manifest hash", hash, record => {
      delete record.outputManifestSha256;
    }, null, "missing the hash workers' output manifest SHA-256"],
    ["a hash record with a malformed output manifest hash", hash, record => {
      record.outputManifestSha256 = record.outputManifestSha256.slice(0, 63);
    }, null, "missing the hash workers' output manifest SHA-256"],
    ["a Batch run with all jobs on one provider", batch, record => {
      record.runs.find(run => run.arm === "two" && run.backend === "native").jobsPerProvider = { "spark-a": 24, "spark-b": 0 };
    }, null, "Batch run 2 needs completed jobs on every provider"],
    ["two Batch providers naming the same physical host", batch, record => {
      record.hosts["spark-b"] = record.hosts["spark-a"];
    }, null, "expected distinct hosts in the n2 fleet"],
    ["Batch output that disagrees across runs", batch, record => {
      record.runs.find(run => run.arm === "two" && run.backend === "native").stdoutDigestSha256Prefix = "1234567890abcdef";
    }, null, "Batch run 2 needs 24 successful native jobs with matching output"],
    ["a split Groups run with all jobs on one host", split, record => {
      const run = record.runs.find(run => run.arm === "two");
      for (const job of Object.values(run.jobs)) job.host = "node-beta";
      return run.round;
    }, null, round => `two machine arm, round ${round} needs ten jobs with useful work on every host`],
    ["a split Groups run with only the diagnostics probe on one host", split, record => {
      const run = record.runs.find(run => run.arm === "two");
      const other = Object.keys(record.providers).find(host => host !== run.jobs.probe.host);
      for (const [id, job] of Object.entries(run.jobs)) if (id !== "probe") job.host = other;
      return run.round;
    }, null, round => `two machine arm, round ${round} needs ten jobs with useful work on every host`],
    ["a renamed probe as the only job on a host", split, record => {
      const run = record.runs.find(run => run.arm === "two");
      const other = Object.keys(record.providers).find(host => host !== run.jobs.probe.host);
      for (const [id, job] of Object.entries(run.jobs)) if (id !== "probe") job.host = other;
      run.jobs.diagnostics = run.jobs.probe;
      delete run.jobs.probe;
      return run.round;
    }, null, round => `two machine arm, round ${round} needs the nine workload jobs and the probe`],
    ["a split Groups run with a missing proof", split, record => {
      const run = record.runs.find(run => run.arm === "two");
      run.proofs--;
      return run.round;
    }, null, round => `two machine arm, round ${round} needs all ten verified proofs`],
    ["a paired Groups round repeated in place of a missing round", paired, record => {
      record.samples.find(([round, arm]) => round === 1 && arm === "two")[0] = 2;
    }, null, "two machine arm, round 1 must have exactly one measured sample"],
    ["a paired Groups sample without CPU evidence for one job", paired, record => {
      record.samples.find(([round, arm]) => round === 3 && arm === "one")[7].pop();
    }, null, "one machine arm, round 3 needs CPU evidence for eight jobs"],
  ];

  for (const [name, file, change, expected, reason] of cases) {
    await t.test(name, () => {
      const path = join(checkout, results, file);
      const original = readFileSync(path, "utf8");
      const record = JSON.parse(original);
      const changed = change(record);
      writeFileSync(path, JSON.stringify(record));
      try {
        const result = generate(checkout, tmpdir());
        if (expected) {
          assert.equal(result.status, 0, result.stderr);
          assert.match(result.stdout, expected);
        } else {
          assert.equal(result.status, 1, result.stderr);
          assert.equal(result.stdout, "");
          assert.equal(result.stderr, file + ": " + (typeof reason === "function" ? reason(changed) : reason) + "\n");
        }
      } finally {
        writeFileSync(path, original);
      }
    });
  }
});
