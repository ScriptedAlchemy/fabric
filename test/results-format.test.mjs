import "./private-home.mjs";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { validateRecord } from "../packages/bench/src/index.ts";

const directory = new URL("../demos/cluster/results/", import.meta.url);
// Results recorded before this rule. Do not add to it: a new result follows the rule.
const grandfathered = new Set(readFileSync(new URL(".grandfathered", directory), "utf8").split("\n").filter(Boolean));

/** What a measurement record must say, or the reason it does not. */
export function recordProblem(record) {
  if (typeof record.scope !== "string" || !record.scope) return 'no "scope": say what was measured, where, and what it does not show';
  if (typeof record.method !== "string" && !Array.isArray(record.method)) return 'no "method": give the command and the order of the runs';
  const hash = record.kernelSha256 ?? record.kernel?.sha256 ?? record.kernels;
  if (!hash) return 'no "kernelSha256" (or "kernel.sha256", or "kernels" for several images): a comparison between unnamed kernel images cannot be attributed';
  return undefined;
}

test("a new measurement record names its scope, method and kernel image", () => {
  for (const name of readdirSync(directory).filter(name => name.endsWith(".json") && !grandfathered.has(name))) {
    const record = JSON.parse(readFileSync(new URL(name, directory), "utf8"));
    if (record.schema === 2) {
      assert.deepEqual(validateRecord(record), [], `demos/cluster/results/${name}`);
    } else {
      const problem = recordProblem(record);
      assert.equal(problem, undefined, `demos/cluster/results/${name}: ${problem}`);
    }
  }
});

test("the rule rejects the comparison that prompted it", () => {
  // hot-pages-local.json compared two kernel images without naming either; its
  // conclusion about the stack patch had to be withdrawn.
  const record = JSON.parse(readFileSync(new URL("hot-pages-local.json", directory), "utf8"));
  assert.match(recordProblem(record), /kernelSha256/);
});

const reference = new URL("../docs/reference.md", import.meta.url);

test("the reference checkpoint medians come from the linked record's motion intervals", () => {
  const readme = readFileSync(reference, "utf8");
  const row = readme.split("\n").find(line => line.startsWith("| [Pause a guest,"));
  assert.ok(row, "docs/reference.md checkpoint benchmark row");
  const path = /\]\(([^)]+)\)/.exec(row)?.[1];
  assert.ok(path, "linked checkpoint measurement");
  const record = JSON.parse(readFileSync(new URL(path, reference), "utf8"));
  const times = [...row.matchAll(/([\d.]+) s(?: at|,)/g)].map(match => Number(match[1]));
  assert.equal(times.length, record.arms.length);
  for (const [index, arm] of record.arms.entries()) {
    const measurements = record.runs.filter(run => run.arm === arm).map(run => run.motion.totalMs).sort((a, b) => a - b);
    const middle = Math.floor(measurements.length / 2);
    const median = measurements.length % 2 ? measurements[middle] : (measurements[middle - 1] + measurements[middle]) / 2;
    assert.equal(times[index], Number((median / 1000).toFixed(2)), `${arm} checkpoint median`);
  }
});

test("the reference fleet and workspace medians match the linked hardware records", () => {
  const readme = readFileSync(reference, "utf8");
  for (const mode of ["fleet", "workspace"]) {
    const row = readme.split("\n").find(line => line.startsWith("| [") && line.includes(`demos/cluster/results/${mode}-`));
    assert.ok(row, `docs/reference.md ${mode} benchmark row`);
    const path = /\]\(([^)]+)\)/.exec(row)?.[1];
    assert.ok(path, `linked ${mode} measurement`);
    const record = JSON.parse(readFileSync(new URL(path, reference), "utf8"));
    assert.equal(record.network, "hardware");
    const work = mode === "workspace" ? ["cold", "warm"] : ["24 independent jobs"];
    const medians = work.flatMap(name => ["one", "all"].map(arm => {
      const summary = record.summary.find(item => item.work === name && item.arm === arm);
      assert.equal(typeof summary?.ms.medianMs, "number", `${mode} ${arm} ${name} median`);
      return Number((summary.ms.medianMs / 1000).toFixed(2));
    }));
    assert.deepEqual([...row.matchAll(/([\d.]+) s\b/g)].map(match => Number(match[1])), medians, mode);
  }
});
