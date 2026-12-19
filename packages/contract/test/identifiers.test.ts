import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  parseExportName,
  parseJobId,
  parseProviderId,
  parsePublisherId,
  parseReleaseName,
  parseSha256,
  parseWorkspaceName,
  parseWorkspacePath,
} from "../src/index.ts";
import { digest, providerId, publisherId } from "./fixtures.ts";

const parsers = [
  ["ProviderId", parseProviderId, providerId],
  ["PublisherId", parsePublisherId, publisherId],
  ["Sha256", parseSha256, digest],
  ["JobId", parseJobId, "job:local.1"],
  ["WorkspaceName", parseWorkspaceName, "rspack-2"],
  ["WorkspacePath", parseWorkspacePath, "/workspace/rspack/crates/core"],
  ["ExportName", parseExportName, "fixtures.ro"],
  ["ReleaseName", parseReleaseName, `fabric_${digest}`],
] as const;

for (const [name, parse, valid] of parsers) {
  test(`${name} returns its branded value`, () => {
    const result = parse(valid);
    assert.deepEqual(result, { ok: true, value: valid });
  });

  test(`${name} rejects invalid input`, () => {
    const result = parse("not a valid value\n");
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.kind, "parse-error");
      assert.equal(result.error.path, "$");
    }
  });
}

test("workspace paths reject parent traversal", () => {
  const result = parseWorkspacePath("/workspace/rspack/../secret");
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "invalid-value");
});

test("identifiers reject non-strings", () => {
  const result = parseJobId(42);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "invalid-type");
});
