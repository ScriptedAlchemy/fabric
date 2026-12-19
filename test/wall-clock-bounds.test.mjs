// A test that asserts an elapsed wall time stayed under a fixed number fails on a busy machine with correct code.
// The hosts this repository targets run at a load average of 20 to 40. On 2026-12-08 two such bounds failed there:
// a 1,000 ms limit on a parse that took 1,135.7 ms of wall time, and a 1,000 ms limit behind a 400 ms deadline.
import "./private-home.mjs";
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const literal = String.raw`[\d_]+(?:\s*\*\s*[\d_]+)?(?![\w.]|\s*[*+]\s*[A-Za-z_(])`;
// A lower bound fails the same way when the host delays the earlier event. Zero only says the time is positive.
const nonzero = String.raw`(?=[\d_]*[1-9])${literal}`;
// A clock reading, or a variable named for a moment: startedAt, firstTime.
const moment = String.raw`(?:performance\.now\(\)|Date\.now\(\)|[\w.]*(?:At|Time)\b)`;
const elapsedValue = String.raw`(?:${moment}\s*-\s*[\w.]+|\b(?:elapsed|elapsedMs|duration|durationMs|took|waited|ms)\b)`;
const matcherBound = new RegExp(String.raw`\bexpect\(\s*${elapsedValue}\s*\)\.toBeLessThan(?:OrEqual)?\(\s*${literal}\s*\)`
  + String.raw`|\bexpect\(\s*${elapsedValue}\s*\)\.toBeGreaterThan(?:OrEqual)?\(\s*${nonzero}\s*\)`);
const bound = new RegExp(String.raw`${elapsedValue}\s*<=?\s*${literal}|${elapsedValue}\s*>=?\s*${nonzero}`);
// An exception sits on the line it excuses: the product rule the bound states, who approved it, and when it lapses.
const exception = /\/\/ wall-clock rule: .+; approved by .+; expires (\d{4}-\d{2}-\d{2})\s*$/;

export function wallClockBound(line, today = new Date().toISOString().slice(0, 10)) {
  if (!/\bassert\b|\bexpect\(/.test(line) || (!bound.test(line) && !matcherBound.test(line))) return false;
  const expires = exception.exec(line)?.[1];
  return expires === undefined || expires < today;
}

// Bounds that existed when this check arrived. Lower a count when you remove one. Do not raise one.
const existing = {
  "test/membership.test.mjs": 1,
  "test/native-job.test.mjs": 2,
};

const fix = "Bound the work, not the clock: use process.cpuUsage() for how much a call computes, wait for the event "
  + "for what must happen first, or bound a wait relative to a deadline the test saw reached. If the bound is itself a "
  + "product rule, end the line with: // wall-clock rule: <the rule>; approved by <person>; expires <YYYY-MM-DD>";

test("the check sees the bounds that failed under load, and not what replaced them", () => {
  for (const line of [
    'assert.ok(performance.now() - started < 1000, "oversized line was buffered for too long");',
    "assert.ok(elapsed < 1_000, `mount grants stayed open for ${elapsed}ms past the queue deadline`);",
    'assert.ok(performance.now() - started < 250, "manifest validation exceeded its small time budget");',
    "assert.ok(Date.now() - began <= 2 * 1000);",
    "expect(elapsed).toBeLessThan(1000);",
    "expect(performance.now() - started).toBeLessThanOrEqual(2 * 1000);",
    "assert.ok(closedAt - firstAt > 2_000, `the first output came ${Math.round(closedAt - firstAt)} ms before the command ended`);",
    "assert.ok(performance.now() - started >= 500);",
    "expect(Date.now() - began).toBeGreaterThan(250);",
  ]) assert.equal(wallClockBound(line), true, line);
  for (const line of [
    'assert.ok(cpuMs() - started < 1000, "oversized line took too much CPU to refuse");',
    "assert.ok(elapsed < deadlineMs + 600, `mount grants stayed open for ${elapsed}ms with a ${deadlineMs} ms queue deadline`);",
    "const elapsed = performance.now() - started;",
    "expect(cpuMs() - started).toBeLessThan(1000);",
    "expect(elapsed).toBeLessThan(deadlineMs + 600);",
    "assert.ok(result.timing.bootMs > 0);",
    "assert.ok(elapsed > 0, \"a positive duration\");",
    "assert.ok(events[3].accepted > stops[1], JSON.stringify(events));",
    "assert.ok(elapsed <= 1500); // wall-clock rule: a guest sees host edits within 1.5 seconds; approved by the owner; expires 2999-01-01",
  ]) assert.equal(wallClockBound(line), false, line);
  assert.equal(wallClockBound("assert.ok(elapsed <= 1500); // wall-clock rule: edits within 1.5 seconds; approved by the owner; expires 2026-01-01",
    "2026-12-08"), true, "an exception lapses on its date");
});

test("no test adds a bound on elapsed wall time", () => {
  const files = ["test/**/*.test.*", "packages/*/test/**/*.test.*"].flatMap(pattern => globSync(pattern, { cwd: root })).sort();
  assert.ok(files.length > 50, "the scan found the test files");
  const found = {};
  for (const file of files) {
    if (file === "test/wall-clock-bounds.test.mjs") continue;
    const lines = readFileSync(new URL(file, root), "utf8").split("\n").flatMap((line, index) => wallClockBound(line) ? [index + 1] : []);
    if (lines.length) found[file] = lines;
  }
  for (const [file, lines] of Object.entries(found)) {
    assert.ok(lines.length <= (existing[file] ?? 0),
      `${file} asserts a bound on elapsed wall time at line ${lines.join(", ")}, and it had ${existing[file] ?? 0} before. ${fix}`);
  }
  for (const [file, count] of Object.entries(existing)) {
    assert.equal(found[file]?.length ?? 0, count,
      `${file} now has fewer wall-clock bounds than this test records. Lower its count in test/wall-clock-bounds.test.mjs.`);
  }
});
