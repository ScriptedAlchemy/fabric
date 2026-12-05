import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

const directory = new URL("../demos/cluster/results/", import.meta.url);
// Results recorded before this rule. Do not add to it: a new result follows the rule.
const grandfathered = new Set(readFileSync(new URL(".grandfathered", directory), "utf8").split("\n").filter(Boolean));

/** What a measurement record must say, or the reason it does not. */
export function recordProblem(record) {
  if (typeof record.scope !== "string" || !record.scope) return 'no "scope": say what was measured, where, and what it does not show';
  if (typeof record.method !== "string" && !Array.isArray(record.method)) return 'no "method": give the command and the order of the runs';
  const hash = record.kernelSha256 ?? record.kernel?.sha256 ?? record.kernels;
  if (!hash) return 'no "kernelSha256" (or "kernel.sha256", or "kernels" for several images): a comparison between unnamed kernel images cannot be attributed (lab/demos/fabric/local-pair.mjs report() supplies it)';
  return undefined;
}

test("a new measurement record names its scope, method and kernel image", () => {
  for (const name of readdirSync(directory).filter(name => name.endsWith(".json") && !grandfathered.has(name))) {
    const problem = recordProblem(JSON.parse(readFileSync(new URL(name, directory), "utf8")));
    assert.equal(problem, undefined, `demos/cluster/results/${name}: ${problem}`);
  }
});

test("the rule rejects the comparison that prompted it", () => {
  // hot-pages-local.json compared two kernel images without naming either; its
  // conclusion about the stack patch had to be withdrawn.
  const record = JSON.parse(readFileSync(new URL("hot-pages-local.json", directory), "utf8"));
  assert.match(recordProblem(record), /kernelSha256/);
});
