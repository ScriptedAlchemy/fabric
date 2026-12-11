import assert from "node:assert/strict";
import test from "node:test";
import { runTestCommands, testCommands } from "../scripts/test.mjs";

const rstest = "node_modules/@rstest/core/bin/rstest.js";

test("the default test command runs the whole Node suite and both Rstest projects", () => {
  const [node, rs, ...extra] = testCommands([]);
  assert.deepEqual(extra, []);
  assert.deepEqual(node.slice(0, 2), ["--test", "--test-reporter=spec"]);
  assert.ok(node.includes("test/test-runner.test.mjs"));
  for (const name of ["9p", "output", "snapshot"]) {
    assert.ok(node.includes(`third_party/unkernel/test/${name}.test.ts`));
  }
  assert.ok(node.every(path => !path.startsWith("test/rstest/")));
  assert.deepEqual(rs, [rstest, "run"]);
});

test("focused test commands select one runner and translate supported flags", () => {
  const file = "test/test-runner.test.mjs";
  assert.deepEqual(testCommands([file, "--test-name-pattern", "focused|full"]), [
    ["--test", "--test-reporter=spec", "--test-name-pattern=focused|full", file],
  ]);
  assert.deepEqual(testCommands(["--project=browser"]), [[rstest, "run", "--project=browser"]]);
  const federation = "test/rstest/federation/federation-http.test.ts";
  assert.deepEqual(testCommands(["--project", "federation", "--test-name-pattern=boots", federation]), [
    [rstest, "run", "--project=federation", "--testNamePattern=boots", `--include=${federation}`],
  ]);
});

test("invalid test selectors are rejected before launching a runner", () => {
  assert.throws(() => testCommands(["--retry=1"]), /Unknown option/);
  assert.throws(() => testCommands(["--project=remote"]), /Unknown test project/);
  assert.throws(() => testCommands(["--project=browser", "test/test-runner.test.mjs"]), /not a test file in the browser project/);
  assert.throws(() => testCommands(["--project=browser", "--project=node"]), /at most once/);
  assert.throws(() => testCommands(["--test-name-pattern="]), /cannot be empty/);
  assert.throws(() => testCommands(["--test-name-pattern=["]), /Invalid regular expression/);
  assert.throws(() => testCommands(["test/missing.test.mjs"]), /not a test file/);
});

test("the test dispatcher runs both runners after a failed test and preserves failure", () => {
  const commands = testCommands([]);
  const calls = [];
  const spawn = (executable, args) => {
    assert.equal(executable, process.execPath);
    calls.push(args);
    return { status: calls.length === 1 ? 7 : 0 };
  };
  assert.equal(runTestCommands(commands, spawn), 7);
  assert.deepEqual(calls, commands);
  const notices = [];
  assert.equal(runTestCommands([commands[0]], () => ({ status: null, signal: "SIGTERM" }), message => notices.push(message)), 1);
  assert.deepEqual(notices, ["Test runner exited on SIGTERM"]);
  assert.throws(() => runTestCommands([commands[0]], () => ({ error: new Error("spawn failed") })), /spawn failed/);
});
