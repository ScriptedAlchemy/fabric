import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { planVitest } from "../src/vitest-plan.ts";

const slow = "src/slow.test.ts";
const files = [slow, "src/fast.test.ts", "src/other.test.ts", "outside.test.ts"];
const members = [{ name: "primary", cpus: 4 }, { name: "peer", cpus: 2 }, { name: "other", cpus: 8 }];
const cases = [9, 8, 7, 6, 5, 4].map((weight, index) => ({
  line: (index + 1) * 10,
  id: createHash("sha256").update(String(index)).digest("hex"),
  ms: weight * 1_000,
}));
const timing = { file: slow, ms: 42_000, cases };
const rest = files.slice(1).map(file => ({ file, ms: 5_000 }));
const previous = [timing, ...rest];

test("cold plans assign native file shards and stay within the number of discovered files", () => {
  assert.deepEqual(planVitest(files.slice(0, 2), members, []), [
    { target: "primary", workers: 4, args: ["--shard=1/2"] },
    { target: "peer", workers: 2, args: ["--shard=2/2"] },
  ]);
  assert.deepEqual(planVitest([slow], members, previous), []);
  assert.deepEqual(planVitest(files, members.slice(0, 1), previous), []);
  assert.deepEqual(planVitest([slow, slow], members, previous), []);
  assert.deepEqual(planVitest(files, [members[0], { ...members[1], name: members[0].name }], previous), []);
  assert.deepEqual(planVitest(files, [members[0], { ...members[1], cpus: 0 }], previous), []);
});

test("a dominant file uses deterministic longest-first groups with one worker reserved per member", () => {
  const expected = [
    { target: "primary", workers: 3, args: ["--shard=1/3", "--exclude=src/slow.test.ts"] },
    { target: "peer", workers: 1, args: ["--shard=2/3", "--exclude=src/slow.test.ts"] },
    { target: "other", workers: 7, args: ["--shard=3/3", "--exclude=src/slow.test.ts"] },
    { target: "primary", workers: 1, args: ["src/slow.test.ts:10", "src/slow.test.ts:60"] },
    { target: "peer", workers: 1, args: ["src/slow.test.ts:20", "src/slow.test.ts:50"] },
    { target: "other", workers: 1, args: ["src/slow.test.ts:30", "src/slow.test.ts:40"] },
  ];
  assert.deepEqual(planVitest(files, members, previous), expected);
  assert.deepEqual(planVitest(files.toReversed(), members, [...rest, { ...timing, cases: cases.toReversed() }]), expected);
});

test("case groups stay nonempty even when several measured case durations are zero", () => {
  const equalAndZero = cases.map((item, index) => ({ ...item, ms: index < 2 ? 15_000 : 0 }));
  const shards = planVitest(files, members, [{ ...timing, cases: equalAndZero }, ...rest]);
  assert.deepEqual(shards.slice(3).map(shard => shard.args), [
    ["src/slow.test.ts:10"], ["src/slow.test.ts:20"],
    ["src/slow.test.ts:30", "src/slow.test.ts:40", "src/slow.test.ts:50", "src/slow.test.ts:60"],
  ]);
});

test("incomplete, ambiguous or unhelpful timing history keeps whole-file shards", () => {
  const cold = planVitest(files, members, []);
  const withCases = changed => [{ ...timing, cases: changed }, ...rest];
  for (const [reason, history] of [
    ["missing files", [timing]],
    ["changed files", [timing, ...rest.slice(1), { file: "old.test.ts", ms: 1 }]],
    ["duplicate file durations", [...previous, ...rest]],
    ["similar file durations", [timing, { ...rest[0], ms: 40_000 }, ...rest.slice(1)]],
    ["too few cases", withCases(cases.slice(0, 2))],
    ["shared lines", withCases([{ ...cases[0], line: cases[1].line }, ...cases.slice(1)])],
    ["shared identities", withCases([{ ...cases[0], id: cases[1].id }, ...cases.slice(1)])],
    ["invalid location", withCases([{ ...cases[0], line: 0 }, ...cases.slice(1)])],
    ["invalid identity", withCases([{ ...cases[0], id: "test name" }, ...cases.slice(1)])],
    ["invalid duration", withCases([{ ...cases[0], ms: Infinity }, ...cases.slice(1)])],
    ["file setup dominates", withCases(cases.map(item => ({ ...item, ms: 100 })))],
    ["one case dominates", withCases(cases.map((item, index) => ({ ...item, ms: index ? 100 : 40_000 })))],
  ]) assert.deepEqual(planVitest(files, members, history), cold, reason);
});

test("case splits require unambiguous filters and room for both shard types", () => {
  for (const [dominant, other] of [
    ["src/[slow].test.ts", files[1]],
    ["-slow.test.ts", files[1]],
    ["src/slow.test.ts\n", files[1]],
    [slow, "generated/SRC/SLOW.test.ts.bak"],
  ]) {
    const discovered = [dominant, other, ...files.slice(2)];
    const history = [{ ...timing, file: dominant }, { ...rest[0], file: other }, ...rest.slice(1)];
    assert.deepEqual(planVitest(discovered, members, history), planVitest(discovered, members, []));
  }
  const fewFiles = files.slice(0, members.length);
  assert.deepEqual(planVitest(fewFiles, members, previous.slice(0, fewFiles.length)), planVitest(fewFiles, members, []));
  const oneCpu = [members[0], { ...members[1], cpus: 1 }, members[2]];
  assert.deepEqual(planVitest(files, oneCpu, previous), planVitest(files, oneCpu, []));
});
