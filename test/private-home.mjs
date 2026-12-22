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
  // Nor does a provider a test starts share images with the caller's own providers.
  process.env.FABRIC_MACHINE_IMAGES = join(home, "machine-images");
  // What providers keep for the whole machine stays out of the caller's cache too.
  process.env.FABRIC_MACHINE_DIR = join(home, "machine");
  // Fabric records every home it uses here.
  process.env.XDG_STATE_HOME = join(home, "state");
  process.on("exit", () => rmSync(home, { recursive: true, force: true }));
}

// A provider a test starts reads an idle host, so the load on the test machine cannot pause its admission.
const steadyHost = `--import=${new URL("./fixtures/steady-host.mjs", import.meta.url)}`;
if (!process.env.NODE_OPTIONS?.includes(steadyHost)) {
  process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, steadyHost].filter(Boolean).join(" ");
}
