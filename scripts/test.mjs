import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readCurrentNativeImage } from "../test/native-image-check.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const rstest = "node_modules/@rstest/core/bin/rstest.js";
const usage = "Usage: npm test -- [--project node|federation|browser] [--test-name-pattern REGEX] [TEST_FILE ...]";

// These vendored host-runtime suites use only in-process streams, small buffers and temporary files.
// Keep them explicit: the rest of the subtree also has tests that need built kernels and hardware.
const nodeTests = () => [
  ...globSync(["test/**/*.test.*", "packages/*/test/**/*.test.*"], { cwd: root, exclude: ["test/rstest/**"] }),
  "third_party/unkernel/test/9p.test.ts",
  "third_party/unkernel/test/disk-lifecycle.test.ts",
  "third_party/unkernel/test/output.test.ts",
  "third_party/unkernel/test/snapshot.test.ts",
].sort();

export function testCommands(args) {
  if (!args.length) return [["--test", "--test-reporter=spec", ...nodeTests()], [rstest, "run"]];
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    project: { type: "string", multiple: true },
    "test-name-pattern": { type: "string", multiple: true },
  } });
  const [project = "node"] = values.project ?? [];
  const [pattern] = values["test-name-pattern"] ?? [];
  if ((values.project?.length ?? 0) > 1 || (values["test-name-pattern"]?.length ?? 0) > 1) {
    throw new Error("Pass each option at most once.");
  }
  if (!["node", "federation", "browser"].includes(project)) throw new Error(`Unknown test project ${JSON.stringify(project)}.`);
  if (pattern === "") throw new Error("The test name pattern cannot be empty.");
  if (pattern !== undefined) new RegExp(pattern);
  const node = project === "node";
  const files = node ? nodeTests() : globSync(`test/rstest/${project}/**/*.test.*`, { cwd: root }).sort();
  const selected = [...new Set(positionals.map(argument => {
    const path = relative(root, resolve(root, argument));
    if (!files.includes(path)) throw new Error(`${JSON.stringify(argument)} is not a test file in the ${project} project.`);
    return path;
  }))];
  if (node) return [["--test", "--test-reporter=spec",
    ...(pattern === undefined ? [] : [`--test-name-pattern=${pattern}`]), ...(selected.length ? selected : files)]];

  // Rstest positional filters match substrings. --include limits the project to the exact paths selected.
  return [[rstest, "run", `--project=${project}`, ...(pattern === undefined ? [] : [`--testNamePattern=${pattern}`]),
    ...selected.map(file => `--include=${file}`)]];
}

export function runTestCommands(commands, spawn = spawnSync, report = console.error) {
  let code = 0;
  for (const args of commands) {
    const { status, error, signal } = spawn(process.execPath, args, { cwd: root, stdio: "inherit" });
    if (error) throw error;
    if (signal) {
      report(`Test runner exited on ${signal}`);
      code = 1;
    } else if (status !== 0) {
      code = status ?? 1;
    }
  }
  return code;
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  let commands;
  try {
    commands = testCommands(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message}\n${usage}`);
    process.exitCode = 2;
  }
  if (commands) {
    readCurrentNativeImage();
    process.exitCode = runTestCommands(commands);
  }
}
