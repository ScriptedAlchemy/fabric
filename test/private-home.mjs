// Every test file imports this module first, so no test, run by scripts/test.mjs or directly with
// node --test, records jobs or state in the caller's Fabric home. The CLI and providers it starts
// inherit the private home through the environment.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A home this module made is marked with FABRIC_TEST_HOME, so test files and nested runs share
// the one a test run made. Any other FABRIC_HOME, including one the caller exported, is replaced.
if (!process.env.FABRIC_TEST_HOME || process.env.FABRIC_HOME !== process.env.FABRIC_TEST_HOME) {
  const home = mkdtempSync(join(tmpdir(), "fabric-test-home-"));
  process.env.FABRIC_HOME = process.env.FABRIC_TEST_HOME = home;
  process.on("exit", () => rmSync(home, { recursive: true, force: true }));
}
