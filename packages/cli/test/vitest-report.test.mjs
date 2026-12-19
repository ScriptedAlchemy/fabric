import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { verifyVitest } from "../src/vitest-report.ts";

const sha = value => createHash("sha256").update(value).digest("hex");
const observed = (fullName, line, status = "passed", duration = 2) => ({
  fullName, status, duration, location: { line },
});
const fileResult = (name, assertionResults, ms = 20) => ({
  name, assertionResults, status: "passed", startTime: 100, endTime: 100 + ms,
});
const report = (...testResults) => ({ success: true, testResults });
const shard = (...args) => ({ target: "test-provider", workers: 1, args });

test("whole-file verification hashes sorted case rows, preserves legitimate skips and keeps private timing data", () => {
  const files = ["spec.test.ts", "nested/spec.test.ts"];
  const shards = [shard("--shard=1/2"), shard("--shard=2/2")];
  const a = report(fileResult("/one/spec.test.ts", [observed("z test", 9), observed("B test", 2)]));
  const b = report(fileResult("/two/nested/spec.test.ts", [
    observed("another test", 8, "todo"),
    observed("known skip", 7, "skipped"),
  ]));
  const verified = verifyVitest(files, shards, [a, b], []);
  assert.deepEqual(verified, {
    passed: 2,
    skipped: 2,
    digest: sha(JSON.stringify([
      ["nested/spec.test.ts", "another test", "todo"],
      ["nested/spec.test.ts", "known skip", "skipped"],
      ["spec.test.ts", "B test", "passed"],
      ["spec.test.ts", "z test", "passed"],
    ])),
    timings: [
      { file: "nested/spec.test.ts", ms: 20 },
      { file: "spec.test.ts", ms: 20, cases: [
        { line: 2, id: sha("B test"), ms: 2 },
        { line: 9, id: sha("z test"), ms: 2 },
      ] },
    ],
  });
  assert.deepEqual(verifyVitest(files, shards, [b, a], []), verified);
});

test("whole-file verification refuses missing, duplicate, neighboring and failed results", () => {
  const files = ["spec.test.ts", "nested/spec.test.ts"];
  const shards = [shard("--shard=1/2"), shard("--shard=2/2")];
  const a = fileResult("/one/spec.test.ts", [observed("works", 1)]);
  const b = fileResult("/two/nested/spec.test.ts", [observed("works", 1)]);
  for (const reports of [
    [report(a)],
    [report(a), report()],
    [report(a), report(a)],
    [report(b), report(b)],
    [report(a), report({ ...b, name: "/two/renested/spec.test.ts" })],
    [report(a), report({ ...b, name: "/two/nested/spec.test.ts.old" })],
    [report(a, b), report()],
    [report(a), report({ ...b, status: "failed" })],
    [report(a), report({ ...b, assertionResults: [observed("works", 1, "failed")] })],
    [report(a), report({ ...b, assertionResults: [observed("works", 1, "pending")] })],
    [report(a), { ...report(b), success: false }],
  ]) {
    assert.throws(() => verifyVitest(files, shards, reports, []), /Vitest/);
  }
});

test("a hot file contributes each selected case once and refreshes its timings", () => {
  const file = "tests/heavy.test.ts";
  const fixtures = [
    fileResult(`/a/${file}`, [observed("one", 10, "passed", 7), observed("two", 100, "skipped")]),
    fileResult(`/b/${file}`, [observed("two", 100, "passed", 8), observed("one", 10, "skipped")]),
  ];
  const small = fileResult("/c/small.test.ts", [observed("real skip", 7, "skipped")]);
  const files = [file, "small.test.ts"];
  const shards = [shard(`${file}:10`), shard(`${file}:100`), shard("--shard=1/1", `--exclude=${file}`)];
  const previous = [{ file, ms: 50, cases: [
    { line: 10, id: sha("one"), ms: 19 },
    { line: 100, id: sha("two"), ms: 21 },
  ] }];
  const verified = verifyVitest(files, shards, [...fixtures.map(result => report(result)), report(small)], previous);
  assert.equal(verified.passed, 2);
  assert.equal(verified.skipped, 1);
  assert.deepEqual(verified.timings.find(timing => timing.file === file), {
    file, ms: 25, cases: [{ line: 10, id: sha("one"), ms: 7 }, { line: 100, id: sha("two"), ms: 8 }],
  });
  const whole = verifyVitest(files, [shard("--shard=1/1")], [report(
    fileResult(`/c/${file}`, [observed("one", 10), observed("two", 100)]), small,
  )], []);
  assert.equal(verified.digest, whole.digest);

  const [a, b] = fixtures;
  const [one, filtered] = a.assertionResults;
  for (const rows of [
    [one],
    [one, one],
    [one, observed("replacement", 100, "skipped")],
    [one, { ...filtered, location: { line: 10 } }],
    [one, { ...filtered, status: "passed" }],
    [{ ...one, status: "skipped" }, filtered],
    [one, { ...filtered, status: "todo" }],
  ]) {
    assert.throws(() => verifyVitest(files, shards, [
      report({ ...a, assertionResults: rows }), report(b), report(small),
    ], previous), /Vitest/);
  }
  assert.throws(() => verifyVitest(files, shards, [report(a), report(b), report(a, small)], previous), /Vitest/);
  assert.throws(() => verifyVitest(files, [shards[0], shards[0], shards[2]], [
    report(a), report(b), report(small),
  ], previous), /Vitest/);
  assert.throws(() => verifyVitest(files, [shards[0], shards[2]], [report(a), report(small)], previous), /Vitest/);
});

test("timing history keeps case data for the longest eligible files", () => {
  const files = Array.from({ length: 7 }, (_, index) => `spec${index}.test.ts`);
  const results = files.map((file, index) => fileResult(`/root/${file}`, [observed(file, 5)], index));
  results[4].assertionResults.push(observed("different name", 5));
  results[5].assertionResults.push(observed(files[5], 6));
  results[6].assertionResults[0].location = undefined;
  const verified = verifyVitest(files, [shard("--shard=1/1")], [report(...results)], []);
  assert.deepEqual(verified.timings.filter(timing => timing.cases).map(timing => timing.file), files.slice(1, 4).reverse());
  assert.equal(verified.passed, 9);
});

test("a project directory may repeat a suite directory name", () => {
  const files = ["a.test.ts", "x/a.test.ts"];
  const reports = files.map(file => report(fileResult("/span-local/vitest.abcdefgh/x/" + file, [observed("works", 1)])));
  assert.equal(verifyVitest(files, [shard("--shard=1/2"), shard("--shard=2/2")], reports, [], "/x").passed, 2);
});
