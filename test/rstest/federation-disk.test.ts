import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { capabilityTest } from "./capability-test.ts";
import { checkMachine } from "./machine-node.ts";

const directory = process.env.FABRIC_RSTEST_DIRECTORY;
capabilityTest("boots the built Node remote from disk", !directory && "needs a built Wasm kernel", async () => {
  assert.ok(directory);
  await checkMachine(pathToFileURL(resolve(directory, "node/mf-manifest.json")).href);
});
