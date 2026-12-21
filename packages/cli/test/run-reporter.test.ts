import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runReporter } from "../src/run.ts";

test("stderr carries report lines and no receipt; --report-fd takes both", () => {
  assert.equal(runReporter(2).receipt, undefined);

  const directory = mkdtempSync(join(tmpdir(), "fabric-run-reporter-"));
  const file = join(directory, "report");
  const fd = openSync(file, "w");
  try {
    const reporter = runReporter(fd);
    reporter.report("fabric: queued");
    reporter.receipt?.({ job: "abc", provider: { name: "beta" } });
  } finally {
    closeSync(fd);
  }
  try {
    assert.equal(readFileSync(file, "utf8"),
      'fabric: queued\nfabric: receipt {"job":"abc","provider":{"name":"beta"}}\n');
  } finally {
    rmSync(directory, { recursive: true });
  }
});
