import "./private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { placeGroups } from "../scripts/group-placement.mjs";

const providers = ["origin", "peer"];

function groups(sizes) {
  return Object.entries(sizes).map(([id, cpus]) => ({ id, cpus, provider: "previous", command: ["/bin/true"] }));
}

function result(measurements) {
  const jobs = Object.entries(measurements).map(([id, [durationMs, workCpuSeconds, setupMs = 0]]) => ({
    id, observation: { setupMs, durationMs, status: 0 }, guest: { workCpuSeconds },
  }));
  return { ok: true, errors: [], groups: jobs, receipts: { published: true, groups: jobs.map(({ id }) => ({
    id, outcome: { status: "done", exitCode: 0 },
  })) } };
}

const order = plan => plan.map(({ id }) => id);

test("fallback starts the probe on the origin and spreads each compressor family", () => {
  const input = groups({ install: 2, "gzip-0": 1, "project-build": 8, "pigz-0": 6, "c-build": 8,
    "gzip-1": 1, "pigz-1": 6, "pigz-2": 6, browser: 2, "project-test": 5, probe: 1 });
  const plan = placeGroups(input, providers, []);
  assert.deepEqual(plan[0], { ...input.at(-1), provider: "origin" });
  assert.ok(order(plan).indexOf("gzip-0") < order(plan).indexOf("install"));
  assert.ok(order(plan).indexOf("project-build") < order(plan).indexOf("project-test"));
  for (const family of ["gzip-", "pigz-"]) {
    const shards = plan.filter(({ id }) => id.startsWith(family));
    assert.notEqual(shards[0].provider, shards[1].provider);
  }
  assert.deepEqual(order(plan).sort(), order(input).sort());
});

test("uses median measured setup, duration and CPU to order work", () => {
  const input = groups({ "project-build": 8, "c-build": 8, "project-test": 5, install: 2, browser: 2 });
  const normal = { "project-build": [3_000, 10], "c-build": [3_000, 12], "project-test": [13_000, 15],
    install: [100, 0.1, 3_200], browser: [1_000, 0.5] };
  const history = [result(normal), result(normal), result({ ...normal, "project-build": [100_000, 100] })];
  assert.deepEqual(order(placeGroups(input, providers, history)),
    ["project-test", "install", "c-build", "project-build", "browser"]);
  assert.deepEqual(order(placeGroups(input, providers, history.toReversed())),
    ["project-test", "install", "c-build", "project-build", "browser"]);
});

test("scales unsharded compressor work and prefers matching shard evidence", () => {
  const input = groups({ "gzip-0": 1, "gzip-1": 1, "pigz-0": 6, "pigz-1": 6, "project-build": 8 });
  const whole = result({ gzip: [16_000, 15], pigz: [18_000, 45], "project-build": [10_000, 25] });
  assert.deepEqual(order(placeGroups(input, providers, [whole])),
    ["project-build", "pigz-0", "pigz-1", "gzip-0", "gzip-1"]);

  const measured = result({ "pigz-0": [2_000, 6], "pigz-1": [12_000, 30] });
  assert.deepEqual(order(placeGroups(input, providers, [whole, measured])),
    ["pigz-1", "project-build", "gzip-0", "gzip-1", "pigz-0"]);
});

test("projects queue contention and balances large jobs before fitting short ones", () => {
  const input = groups({ install: 2, "project-test": 11, "project-build": 12, "c-build": 12, probe: 1, browser: 3 });
  const history = [result({ "project-build": [12_000, 100], "c-build": [10_000, 90], "project-test": [7_000, 20],
    browser: [3_000, 2], install: [1_000, 1], probe: [10_000, 0] })];
  const plan = placeGroups(input, providers, history);
  const placement = Object.fromEntries(plan.map(({ id, provider }) => [id, provider]));
  assert.notEqual(placement["project-build"], placement["c-build"]);
  assert.equal(placement["project-test"], placement["c-build"]);
  assert.deepEqual(order(plan), ["probe", "project-build", "c-build", "project-test", "browser", "install"]);
  assert.ok(plan.filter(({ provider }) => provider === placement["project-test"]).reduce((sum, group) => sum + group.cpus, 0) > 20);
});

test("ignores failed, unpublished, mismatched and malformed evidence", () => {
  const input = groups({ "gzip-0": 1, "gzip-1": 1, "project-build": 8, install: 2 });
  const fallback = placeGroups(input, providers, []);
  const sample = () => result({ install: [80_000, 50] });
  const invalid = [
    null,
    { ...sample(), ok: false },
    { ...sample(), errors: ["failed output verification"] },
    { ...sample(), receipts: null },
    ...[
      value => { value.receipts.published = false; },
      value => { value.receipts.error = "failed export"; },
      value => { value.receipts.groups[0].id = "different"; },
      value => { value.receipts.groups[0].outcome.exitCode = 1; },
      value => { value.groups.push(value.groups[0]); },
      value => { value.groups[0].observation.status = 1; },
      value => { value.groups[0].observation.setupMs = -1; },
      value => { value.groups[0].observation.durationMs = "80000"; },
      value => { value.groups[0].observation.durationMs = Infinity; },
      value => { value.groups[0].guest.workCpuSeconds = -1; },
      value => { value.groups[0].guest.workCpuSeconds = null; },
    ].map(change => {
      const value = sample();
      change(value);
      return value;
    }),
  ];
  assert.deepEqual(placeGroups(input, providers, invalid), fallback);
  assert.equal(placeGroups(input, providers, [...invalid, sample()])[0].id, "install");
});

test("returns new plan objects without changing the input and accepts a single provider", () => {
  const input = groups({ install: 2, "gzip-0": 1, "project-build": 8, "gzip-1": 1, probe: 1 });
  const history = [result({ "project-build": [10_000, 20] })];
  const previous = structuredClone({ input, history });
  input.forEach(Object.freeze);
  Object.freeze(input);
  const plan = placeGroups(input, ["origin"], history, 8);
  assert.notEqual(plan, input);
  assert.deepEqual({ input, history }, previous);
  for (const group of plan) {
    const original = input.find(({ id }) => id === group.id);
    assert.notEqual(group, original);
    assert.deepEqual(group, { ...original, provider: "origin" });
  }
  assert.throws(() => placeGroups(input, ["origin"], history, 7), /project-build.*between 1 and 7/);
  assert.throws(() => placeGroups(input, ["origin", "origin"], history), /distinct provider/);
});
