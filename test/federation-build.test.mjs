import assert from "node:assert/strict";
import { globSync, readFileSync, statSync } from "node:fs";
import test from "node:test";

test("tests check the federation build through the shared helper", () => {
  const root = new URL("../", import.meta.url);
  const files = globSync(["test/**/*", "packages/*/test/**/*"], {
    cwd: root, exclude: ["test/rstest/**", "test/built-checkout.mjs"],
  }).filter(file => statSync(new URL(file, root)).isFile());
  assert.ok(files.length > 50, "found checkout tests");
  const manifest = ["dist", "node", "mf-manifest.json"].join("/");
  const probes = files.filter(file => readFileSync(new URL(file, root)).includes(manifest)).sort();
  assert.deepEqual(probes, [], "Import needsFederationBuild from test/built-checkout.mjs to check the federation build.");
});
