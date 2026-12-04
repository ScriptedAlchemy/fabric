const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { basename } = require("node:path");

const report = JSON.parse(readFileSync(process.argv[2], "utf8"));
assert.equal(report.success, true);
assert.deepEqual(
  [report.numTotalTests, report.numPassedTests, report.numFailedTests, report.numPendingTests],
  [60, 60, 0, 0],
);
const suites = report.testResults.map(suite => [basename(suite.name), suite.assertionResults.length]);
assert.deepEqual(suites.sort(), [["check.test.ts", 49], ["roles.test.ts", 11]]);

const cases = report.testResults.flatMap(suite => suite.assertionResults.map(test => {
  assert.equal(test.status, "passed");
  return JSON.stringify([basename(suite.name), ...test.ancestorTitles, test.title]);
}));
cases.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
const digest = createHash("sha256").update("[" + cases.join(",") + "]").digest("hex");
assert.equal(digest, "7a6e0d1d597c0983a7da011c3c93e32afb22c2ebbe959c66537780c605688023");
console.log("T3_OK 8c8e9dfb3650ed2085f17ab4f80a16c2f97d5c73 60/60 " + digest);
