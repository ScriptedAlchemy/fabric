import assert from "node:assert/strict";
import test from "node:test";
import { parseArtifactManifest } from "../src/index.ts";
import { artifactManifest } from "./fixtures.ts";

test("an application release needs no guest kernel", () => {
  const result = parseArtifactManifest({ ...artifactManifest, kernels: [] });
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.value.kernels, []);
});

test("kernel-free releases preserve validation of every declared kernel digest", () => {
  for (const kernels of [["invalid"], ["a".repeat(64), "a".repeat(64)], null]) {
    assert.equal(parseArtifactManifest({ ...artifactManifest, kernels }).ok, false);
  }
  const { kernels: _kernels, ...missing } = artifactManifest;
  assert.equal(parseArtifactManifest(missing).ok, false);
});
