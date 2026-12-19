import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runnerEnvironment, testCommands } from "../scripts/test.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const nodeFile = "packages/contract/test/identifiers.test.ts";
const federationFile = "test/rstest/federation/release-gate.test.mjs";
const browserFile = "test/rstest/browser/federation-browser.test.ts";
const inventory = [nodeFile, federationFile, browserFile];
// Exercise a standalone CLI invocation rather than inheriting the parent's test-runner IPC context.
const commandEnvironment = { ...process.env };
delete commandEnvironment.NODE_TEST_CONTEXT;

test("the default gate keeps both runners and focused paths select their own runner", () => {
  const full = testCommands([], inventory);
  assert.equal(full.length, 2);
  assert.ok(full[0].includes(nodeFile));
  assert.deepEqual(full[1], ["node_modules/@rstest/core/bin/rstest.js", "run"]);
  assert.equal(testCommands([nodeFile], inventory).length, 1);
  assert.deepEqual(testCommands([federationFile], inventory), [["node_modules/@rstest/core/bin/rstest.js", "run", federationFile]]);
  assert.deepEqual(testCommands(["test/rstest/**", "--project=browser"], inventory), [["node_modules/@rstest/core/bin/rstest.js", "run", "--project", "browser", browserFile]]);
  assert.equal(testCommands(["packages/contract/test", nodeFile], inventory)[0].filter(arg => arg === nodeFile).length, 1);
});

test("limiting concurrent Node files preserves both projects and all selected files", () => {
  const [node, rstest] = testCommands([], inventory, "4");
  assert.deepEqual(node, ["--test", "--test-reporter=spec", "--test-concurrency=4", nodeFile]);
  assert.deepEqual(rstest, ["node_modules/@rstest/core/bin/rstest.js", "run"]);
  for (const value of ["0", "-1", "1.5", "auto"]) {
    assert.throws(() => testCommands([], inventory, value), /FABRIC_TEST_CONCURRENCY/);
  }
});

test("each runner gets a private home and 256 MiB work disks unless the caller names a size, and only the Node runner gets the build directory", () => {
  assert.deepEqual(runnerEnvironment(["--test"], "custom-output", "/tmp/private", { HOME: "/home/user", FABRIC_HOME: "/home/user/.fabric" }),
    { HOME: "/home/user", FABRIC_HOME: "/tmp/private", FABRIC_WORK_DISK_MIB: "256", UNKERNEL_BUILD_DIR: "custom-output" });
  assert.deepEqual(runnerEnvironment(["node_modules/@rstest/core/bin/rstest.js", "run"], "custom-output", "/tmp/private", { FABRIC_WORK_DISK_MIB: "1024" }),
    { FABRIC_HOME: "/tmp/private", FABRIC_WORK_DISK_MIB: "1024" });
  assert.deepEqual(runnerEnvironment(["--test"], undefined, "/tmp/private", {}), { FABRIC_HOME: "/tmp/private", FABRIC_WORK_DISK_MIB: "256" });
});

test("the CLI tests run directly leave the caller's home untouched, whether or not it exported FABRIC_HOME", t => {
  const home = mkdtempSync(join(tmpdir(), "fabric-caller-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const fabricHome of [undefined, join(home, ".fabric")]) {
    const env = { ...commandEnvironment, HOME: home };
    delete env.FABRIC_HOME;
    delete env.FABRIC_TEST_HOME;
    if (fabricHome) env.FABRIC_HOME = fabricHome;
    const result = spawnSync(process.execPath, ["--test", "packages/cli/test/cli.test.ts"], { cwd: root, encoding: "utf8", env });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(existsSync(join(home, ".fabric")), false, `a test job was recorded in the caller's home with FABRIC_HOME=${fabricHome}`);
  }
});

test("name filters reach both test runners in their supported syntax", () => {
  const commands = testCommands(["--test-name-pattern", "release.*bytes"], inventory);
  assert.ok(commands[0].includes("--test-name-pattern=release.*bytes"));
  assert.deepEqual(commands[1], ["node_modules/@rstest/core/bin/rstest.js", "run", "--testNamePattern", "release.*bytes"]);
  assert.equal(testCommands(["--project", "node"], inventory).length, 1);
});

test("the benchmark workspace test command includes its JavaScript and TypeScript tests", () => {
  const workspace = new URL("../packages/bench/", import.meta.url);
  const { scripts } = JSON.parse(readFileSync(new URL("package.json", workspace), "utf8"));
  const [node, runner, ...selectors] = scripts.test.split(" ");
  assert.equal(node, "node");
  assert.equal(new URL(runner, workspace).href, new URL("../scripts/test.mjs", import.meta.url).href);
  const [command] = testCommands(selectors);
  assert.ok(command.includes("packages/bench/test/harness.test.ts"));
  assert.ok(command.includes("packages/bench/test/span.test.mjs"));
  assert.ok(command.includes("packages/bench/test/fleet.test.mjs"));
  assert.ok(command.filter(arg => arg.includes(".test.")).every(file => file.startsWith("packages/bench/test/")));
});

test("unsupported options, invalid patterns and unmatched selections fail before dispatch", () => {
  for (const args of [["missing.test.ts"], ["--watch"], ["--project", "missing"], ["--project"], ["--test-name-pattern"], ["--test-name-pattern=["], ["--project=node", federationFile]]) {
    assert.throws(() => testCommands(args, inventory));
  }
});

test("the command runs only the selected file and named test", () => {
  const result = spawnSync(process.execPath, ["scripts/test.mjs", nodeFile, "--test-name-pattern=^ProviderId returns its branded value$"], { cwd: root, encoding: "utf8", env: commandEnvironment });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /ProviderId returns its branded value/);
  assert.match(result.stdout, /tests 1\b/);
  assert.doesNotMatch(result.stdout, /Sha256 returns its branded value|Test Files|rstest\//);
});

test("an invalid command selector exits unsuccessfully without starting a suite", () => {
  const result = spawnSync(process.execPath, ["scripts/test.mjs", "does-not-exist.test.ts"], { cwd: root, encoding: "utf8", env: commandEnvironment });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No test files match/);
  assert.equal(result.stdout, "");
});
