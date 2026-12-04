import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { relative } from "node:path";

const [workers, peak, pids] = process.argv.slice(2).map(Number);
const expected = readFileSync("/opt/vitest/expected-files", "utf8").trimEnd().split("\n").sort();
const report = JSON.parse(readFileSync("/tmp/vitest-report.json", "utf8"));
assert.equal(report.success, true, "Vitest reported a failure");
const files = report.testResults.map(({ name, status, assertionResults }) => {
  const file = relative(process.cwd(), name);
  assert.equal(status, "passed", file);
  const counts = { passed: 0, skipped: 0, todo: 0 };
  for (const test of assertionResults) {
    assert.ok(Object.hasOwn(counts, test.status), `${file}: ${test.fullName} is ${test.status}`);
    counts[test.status]++;
  }
  assert.ok(counts.passed, `${file}: no test ran`);
  return { file, counts };
}).sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
assert.deepEqual(files.map(({ file }) => file), expected, "Vitest ran a different set of test files");
writeFileSync("/tmp/vitest-observed.json", JSON.stringify({
  files: files.length, passedTests: report.numPassedTests,
  workers, peakWorkerProcesses: peak, observedWorkerPids: pids,
}));
console.log(createHash("sha256").update(JSON.stringify(files)).digest("hex"));
