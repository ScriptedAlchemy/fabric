import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { mainModule } from "../src/build-dir.ts";

const cwd = mkdtempSync(join(tmpdir(), "fabric-ci-doctor-"));
test.after(() => rmSync(cwd, { recursive: true, force: true }));
const directory = join(cwd, ".github/workflows");
mkdirSync(directory, { recursive: true });
function doctor(...args: string[]) {
  const result = spawnSync(process.execPath, [mainModule, "ci", "doctor", ...args], { cwd, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test("ci doctor checks the selected job and both ends of an artifact without running code", () => {
  writeFileSync(join(directory, "ci.yml"), `permissions: { contents: read }
jobs:
  portable:
    runs-on: fabric-linux
    timeout-minutes: 35
    steps:
      - run: touch must-not-exist
  linux-test:
    runs-on: ubuntu-latest
    timeout-minutes: 36
    permissions: { id-token: write }
    steps:
      - uses: ./.github/actions/setup-bazel
        with: { tailscale-client-id: hidden-value }
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/upload-artifact@v7
        with: { name: debug-cli, path: target/debug/tool }
  consume:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/download-artifact@v8
        with: { name: debug-cli }
`);
  const portable = doctor("--job", "portable");
  assert.equal(portable.status, 0, portable.stderr);
  assert.match(portable.stdout, /portable · no known blockers/);
  assert.doesNotMatch(portable.stdout, /linux-test|debug-cli/);
  assert.equal(existsSync(join(cwd, "must-not-exist")), false);
  const all = doctor(".github/workflows/ci.yml");
  assert.equal(all.status, 1, all.stderr);
  assert.match(all.stdout, /timeout 36 min\. Set a limit of 1 to 35 min \(59 min guest including up to 5 min idle\)/);
  assert.match(all.stdout, /360 min/);
  assert.match(all.stdout, /Tailscale.*OIDC/);
  assert.doesNotMatch(all.stdout + all.stderr, /hidden-value/);
  for (const job of ["build", "consume"]) {
    const result = doctor("--job", job);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /debug-cli from build to consume.*architectures/);
  }
  assert.equal(doctor("--job", "missing").status, 2);
});

test("ci doctor refuses duplicate jobs and file links, and flags unsupported execution", () => {
  writeFileSync(join(cwd, "bad.yml"), "jobs:\n  same: {}\n  same: {secret: hidden-value}\n");
  const invalid = doctor("bad.yml");
  assert.equal(invalid.status, 2);
  assert.doesNotMatch(invalid.stderr, /hidden-value/);
  writeFileSync(join(cwd, "container.yml"), `jobs:
  tests:
    runs-on: ubuntu-latest
    container: node:26
    timeout-minutes: \${{ inputs.timeout }}
    steps: [{run: "true"}]
`);
  const result = doctor("container.yml");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /dynamic/);
  assert.match(result.stdout, /Docker/);
  symlinkSync("container.yml", join(cwd, "link.yml"));
  assert.equal(doctor("link.yml").status, 2);
});
