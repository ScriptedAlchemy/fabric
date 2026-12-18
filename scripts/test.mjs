import { spawnSync } from "node:child_process";
import { globSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readCurrentNativeImage } from "../test/native-image-check.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const usage = "Usage: npm test -- [--project node|federation|browser] [--test-name-pattern REGEXP] [test paths or quoted globs]";

// These vendored host-runtime suites use only in-process streams, small buffers and temporary files.
// Keep them explicit: the rest of the subtree also has tests that need built kernels and hardware.
const vendor = [
  "third_party/unkernel/test/9p.test.ts",
  "third_party/unkernel/test/disk-lifecycle.test.ts",
  "third_party/unkernel/test/output.test.ts",
  "third_party/unkernel/test/snapshot.test.ts",
];

function project(file) {
  if (file.startsWith("test/rstest/federation/")) return "federation";
  if (file.startsWith("test/rstest/browser/")) return "browser";
  return "node";
}

/** Resolve selectors before either runner starts, so a typo cannot silently run everything. */
export function testCommands(argv = [], inventory = [...globSync(["test/**/*.test.*", "packages/*/test/**/*.test.*"], { cwd: root }), ...vendor], concurrency = process.env.FABRIC_TEST_CONCURRENCY) {
  const projects = new Set();
  const selectors = [];
  let pattern;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const [flag] = arg.split("=", 1);
    if (flag === "--project" || flag === "--test-name-pattern") {
      const value = arg.includes("=") ? arg.slice(flag.length + 1) : argv[++index];
      if (value === undefined) throw new TypeError(`${flag} requires a value. ${usage}`);
      if (flag === "--project") {
        if (!["node", "federation", "browser"].includes(value)) throw new TypeError(`Unknown test project ${value}. ${usage}`);
        projects.add(value);
      } else {
        if (pattern !== undefined) throw new TypeError("Pass --test-name-pattern only once");
        new RegExp(value);
        pattern = value;
      }
    } else if (arg.startsWith("-")) {
      throw new TypeError(`Unsupported test option ${arg}. ${usage}`);
    } else {
      selectors.push(relative(root, resolve(root, arg)).replaceAll("\\", "/"));
    }
  }
  const available = [...new Set(inventory)].filter(file => !projects.size || projects.has(project(file))).sort();
  const selected = new Set();
  for (const selector of selectors) {
    const matching = available.filter(file => selector === "" || file === selector || file.startsWith(`${selector}/`) || matchesGlob(file, selector));
    if (!matching.length) throw new TypeError(`No test files match ${selector} in the selected projects`);
    for (const file of matching) selected.add(file);
  }
  const files = selectors.length ? [...selected].sort() : available;
  const node = files.filter(file => project(file) === "node");
  const rstest = files.filter(file => project(file) !== "node");
  const commands = [];
  if (concurrency !== undefined && !/^[1-9]\d*$/.test(concurrency)) {
    throw new TypeError("FABRIC_TEST_CONCURRENCY must be a positive integer.");
  }
  if (node.length) commands.push(["--test", "--test-reporter=spec",
    ...(concurrency ? [`--test-concurrency=${concurrency}`] : []), ...(pattern === undefined ? [] : [`--test-name-pattern=${pattern}`]), ...node]);
  if (rstest.length) commands.push([
    "node_modules/@rstest/core/bin/rstest.js", "run",
    ...[...projects].filter(name => name !== "node").flatMap(name => ["--project", name]),
    ...(pattern === undefined ? [] : ["--testNamePattern", pattern]),
    ...(selectors.length ? rstest : []),
  ]);
  if (!commands.length) throw new TypeError("No test files match the selected projects");
  return commands;
}

const suiteWorkDiskMiB = "256";

export function runnerEnvironment(args, federationDirectory, home, environment = process.env) {
  return { ...environment, FABRIC_HOME: home, FABRIC_WORK_DISK_MIB: environment.FABRIC_WORK_DISK_MIB ?? suiteWorkDiskMiB,
    ...(args[0] === "--test" && federationDirectory !== undefined && { UNKERNEL_BUILD_DIR: federationDirectory }) };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0])) console.log(usage);
  else {
    let home;
    try {
      const commands = testCommands(argv);
      readCurrentNativeImage();
      const { configuredFederationDirectory } = await import("./federation-inputs.mjs");
      home = mkdtempSync(join(tmpdir(), "fabric-test-home-"));
      for (const args of commands) {
        const env = runnerEnvironment(args, configuredFederationDirectory, home);
        const { status, error, signal } = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit", env });
        if (error) throw error;
        if (signal) console.error(`Test runner exited on ${signal}`);
        if (status !== 0) process.exitCode = status ?? 1;
      }
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    } finally {
      if (home) rmSync(home, { recursive: true, force: true });
    }
  }
}
