import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { TlaRunError, runTla, tlaModels } from "../scripts/test-tla.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const tlaInstalled = existsSync(join(root, "test", "tla", "node_modules", "tla", "package.json"));

test("the TLA runner selects every checked-in model", () => {
  const expected = [
    "admissions-direct.tla.ts", "bind-model.tla.ts", "file-grant-store.tla.ts", "lane-memory.tla.ts",
    "lease-direct.tla.ts", "locks-claims.tla.ts", "locks-records.tla.ts", "placement.tla.ts",
    "proofs-combined.tla.ts", "proofs-digest.tla.ts", "proofs-images.tla.ts", "refresh-model.tla.ts",
  ].map(name => join(root, "test", "tla", name));
  assert.deepEqual(tlaModels(), expected);
});

test("the TLA runner fails on a violated invariant and reports its trace",
  { skip: tlaInstalled ? false : "run npm ci --prefix test/tla to install the pinned TLA-ts executable" }, t => {
  const directory = mkdtempSync(join(tmpdir(), "fabric-tla-fixture-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const model = join(directory, "violation.tla.ts");
  writeFileSync(model, `let count = 0;
export const bump = () => {
  count = 1;
};
export const staysZero = () => count === 0;
`);
  assert.throws(() => runTla([model], { cwd: directory, log: () => {} }), error => {
    assert.ok(error instanceof TlaRunError);
    assert.equal(error.status, 12);
    assert.match(error.output, /Invariant staysZero is violated/);
    assert.match(error.output, /State 2: <bump/);
    return true;
  });
  const result = spawnSync(process.execPath, [join(root, "scripts", "test-tla.mjs"), model], {
    cwd: root, encoding: "utf8",
  });
  assert.equal(result.status, 12);
  assert.match(`${result.stdout}${result.stderr}`, /Invariant staysZero is violated/);
  assert.match(`${result.stdout}${result.stderr}`, /State 2: <bump/);
  assert.deepEqual(readdirSync(directory), ["violation.tla.ts"]);
});

test("the TLA runner reports spawn errors and terminating signals", () => {
  const model = join(root, "test", "tla", "admissions-direct.tla.ts");
  const failure = (result, pattern) => assert.throws(
    () => runTla([model], {
      tla: { executable: "mock-tla" },
      log: () => {},
      spawn: () => ({ status: null, signal: null, stdout: "", stderr: "", ...result }),
    }),
    error => error instanceof TlaRunError && pattern.test(error.message),
  );
  failure({ error: new Error("spawn ENOENT") }, /Could not start TLA-ts/);
  failure({ signal: "SIGTERM" }, /was terminated by SIGTERM/);
  failure({ status: 14, stdout: "failed output\n" }, /exit status 14/);
});
