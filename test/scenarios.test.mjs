import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createScenarios, scenarioOptions } from "../demos/fabric/scenarios.mjs";

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "fabric-scenario-"));
  for (const directory of ["bin", "tmp/in", "tmp/gz", "work/rspack", "work/tgt"]) mkdirSync(join(root, directory), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function executable(root, name, script) {
  writeFileSync(join(root, "bin", name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

function run(root, script, workers = 2) {
  return spawnSync("sh", ["-ec", script.replaceAll("/tmp/", `${root}/tmp/`).replaceAll("/work/", `${root}/work/`), "scenario", String(workers)], {
    encoding: "utf8", timeout: 10_000, env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` },
  });
}

test("scenario comparisons reject invalid counts, labels and incomplete disk arms before boot", () => {
  for (const value of ["0", "-1", "1.5", "NaN", "Infinity", "9007199254740992"]) {
    assert.throws(() => scenarioOptions({ ROUNDS: value }), /ROUNDS must be a positive integer/);
    assert.throws(() => scenarioOptions({ BUILDS: value }), /BUILDS must be a positive integer/);
  }
  assert.throws(() => scenarioOptions({ ARMS: "one tow" }), /Unknown arm "tow"/);
  assert.throws(() => scenarioOptions({ ARMS: "split" }), /Unknown arm "split" for cpu/);
  assert.throws(() => scenarioOptions({ SCENARIOS: "constructor" }), /Unknown scenario/);
  assert.throws(() => scenarioOptions({ SCENARIOS: "roots" }), /roots is an arm of builds/);
  assert.throws(() => scenarioOptions({ SCENARIOS: "builds", ARMS: "one roots", BUILD_DISK: "a.img" }), /needs BUILD_DISK_B/);
  assert.throws(() => scenarioOptions({ ARMS: "one one" }), /must not contain duplicates/);
  const options = scenarioOptions({ SCENARIOS: " builds ", ARMS: " one  roots\t", BUILD_DISK: "a.img", BUILD_DISK_B: "b.img", BUILDS: "1", ROUNDS: "2" });
  assert.deepEqual(options, { rounds: 2, builds: 1, wanted: ["builds"], armNames: ["one", "roots"], warm: false });
});

test("compression checks every worker and verifies decompression against each original input", t => {
  const root = workspace(t), scenario = createScenarios().compress;
  for (const worker of [1, 2]) writeFileSync(join(root, "tmp/in", String(worker)), `worker ${worker}\n`.repeat(100));
  const prepared = run(root, scenario.prepare);
  assert.equal(prepared.status, 0, prepared.stderr);
  const result = run(root, scenario.script);
  assert.equal(result.status, 0, result.stderr);
  const expected = createHash("sha256").update([1, 2].map(worker =>
    `${createHash("sha256").update(readFileSync(join(root, "tmp/in", String(worker)))).digest("hex")}  -\n`).join("")).digest("hex");
  assert.equal(result.stdout.trim(), expected);

  executable(root, "gzip", "exit 42");
  const failed = run(root, scenario.script);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /a workload worker failed/);
  rmSync(join(root, "bin/gzip"));

  executable(root, "gunzip", "exit 42");
  const decompressor = run(root, scenario.script);
  assert.notEqual(decompressor.status, 0);
  assert.match(decompressor.stderr, /decompression failed/);

  executable(root, "gunzip", "printf 'a different successful result\\n'");
  const changed = run(root, scenario.script);
  assert.notEqual(changed.status, 0);
  assert.match(changed.stderr, /compression changed worker 1 input/);
});

test("CPU workers cannot report success after printing output and exiting unsuccessfully", t => {
  const root = workspace(t);
  executable(root, "awk", "printf '1 10\\n'; exit 42");
  const result = run(root, createScenarios().cpu.script, 1);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /a workload worker failed/);
});

const fakeCargo = `mkdir -p "$CARGO_TARGET_DIR/debug/deps"
printf 'first library' > "$CARGO_TARGET_DIR/debug/deps/libone.rlib"
printf 'second library' > "$CARGO_TARGET_DIR/debug/deps/lib two.rlib"`;

test("each build must produce artifacts, including builds after a successful one", t => {
  const root = workspace(t), scenario = createScenarios(2).builds;
  executable(root, "cargo", fakeCargo);
  const successful = run(root, scenario.script);
  assert.equal(successful.status, 0, successful.stderr);
  assert.match(successful.stdout.trim(), /^[0-9a-f]{64}$/);
  rmSync(join(root, "work/tgt/2"), { recursive: true });
  executable(root, "cargo", `case "$CARGO_TARGET_DIR" in */2) exit 0;; esac\n${fakeCargo}`);
  const missing = run(root, scenario.script);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /build 2 produced no .rlib/);
});

test("build verification propagates failures while reading library hashes", t => {
  const root = workspace(t);
  executable(root, "cargo", fakeCargo);
  executable(root, "sha256sum", "exit 42");
  const result = run(root, createScenarios(1).builds.script);
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout.trim(), "");
});

test("separate-root and shared-root builds use the same digest order for odd and single build counts", t => {
  const root = workspace(t);
  executable(root, "cargo", fakeCargo);
  // Emulate only chroot/path translation. The generated shell and both parallel
  // halves execute normally, including their wait status and artifact checks.
  writeFileSync(join(root, "bin/chroot"), `#!${process.execPath}\n` + String.raw`
const { spawnSync } = require("node:child_process");
const [root, ...args] = process.argv.slice(2);
const index = args.indexOf("/bin/sh");
const script = args[index + 2].replaceAll(process.env.CASE_ROOT + "/work/", process.env.CASE_ROOT + root + "/work/");
const result = spawnSync("sh", ["-ec", script], { stdio: "inherit" });
process.exit(result.status ?? 1);
`, { mode: 0o755 });
  for (const buildRoot of ["buildroot", "buildroot2"]) {
    for (const directory of ["work/rspack", "work/tgt"]) mkdirSync(join(root, buildRoot, directory), { recursive: true });
  }
  for (const builds of [1, 3]) {
    const scenarios = createScenarios(builds);
    const expected = run(root, scenarios.builds.script);
    assert.equal(expected.status, 0, expected.stderr);
    const script = scenarios.roots.command({ primary: "f", secondary: "f0" }).replaceAll("/tmp/", `${root}/tmp/`).replaceAll("/work/", `${root}/work/`);
    const result = spawnSync("sh", ["-ec", script], { encoding: "utf8", timeout: 10_000,
      env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, CASE_ROOT: root } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), expected.stdout.trim());
  }
});
