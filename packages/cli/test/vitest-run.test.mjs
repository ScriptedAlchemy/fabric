import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { runVitest } from "../src/vitest-run.ts";

const command = { path: "pnpm", argv: ["pnpm", "test"], env: [], cwd: "/workspace" };
const files = ["slow.test.js", "b.test.js", "c.test.js"];
const discovery = files.map(file => [file, createHash("sha256").update(file).digest("hex")]);
const success = { status: 0 };

function fixture(...steps) {
  const calls = [], output = [], verified = [];
  const span = {
    ready: async () => ["a", "b"].map(member => ({ member, cpus: 4 })),
    async run(actual, io) {
      calls.push(actual);
      assert.ok(steps.length, "unexpected command or replay");
      const { exit = success, data, stderr } = steps.shift();
      if (stderr) await io.output(2, Buffer.from(stderr));
      if (data) {
        const bytes = Buffer.from(JSON.stringify(data));
        await io.output(1, bytes.subarray(0, 7));
        await io.output(1, bytes.subarray(7));
      }
      return { exit };
    },
  };
  const io = { output(fd, bytes) { output.push([fd, bytes.toString()]); } };
  return { calls, output, verified, run: (previous = []) =>
    runVitest(span, command, io, { previous, verified: value => verified.push(value) }) };
}

test("a declined split never starts an unguarded test process", async () => {
  const f = fixture({ data: [] });
  const exit = await f.run();
  assert.equal(exit.neverStarted, true);
  assert.match(exit.error, /No suitable Vitest split/);
  assert.equal(exit.status, undefined);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.verified, []);
});

test("a Span loss, failed shard or incomplete report never trains or retries", async () => {
  for (const exit of [{ signal: 9 }, { status: 17 }, { error: "lost" }]) {
    const f = fixture({ data: discovery, stderr: "discovered" }, { exit });
    assert.deepEqual(await f.run(), exit);
    assert.deepEqual(f.output[0], [2, "discovered"]);
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.verified, []);
  }
  const f = fixture({ data: discovery }, {}, { data: [] });
  const exit = await f.run();
  assert.match(exit.error, /Vitest/);
  assert.equal(exit.status, undefined);
  assert.deepEqual(f.verified, []);
  assert.equal(f.calls.length, 3);
});

test("only identical source can reuse a slow file's verified cases", async () => {
  const cases = [1, 2].map(line => ({ fullName: "test " + line, location: { line }, duration: 3000, status: "passed" }));
  const reports = [[0, 1], [2]].map(indices => ({ success: true, testResults: indices.map(i => ({
    name: "/workspace/" + files[i], status: "passed", startTime: 0, endTime: i === 0 ? 6000 : 100, assertionResults: cases,
  })) }));
  const first = fixture({ data: discovery }, {}, { data: reports });
  assert.deepEqual(await first.run(), success);
  assert.ok(first.output.every(([fd]) => fd === 2));
  assert.equal(first.verified[0].passed, 6);
  const hot = fixture({ data: discovery }, { exit: { status: 1 } });
  await hot.run(first.verified[0].timings);
  assert.match(hot.calls[1].argv[2], /--exclude=slow.test.js/);
  const changed = fixture({ data: [[files[0], "new revision"], ...discovery.slice(1)] }, { exit: { status: 1 } });
  await changed.run(first.verified[0].timings);
  assert.doesNotMatch(changed.calls[1].argv[2], /--exclude=/);
});
