import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

test("the T3 guest chooses npm mode from its routes and publishes the real workload status", t => {
  const root = mkdtempSync(join(tmpdir(), "fabric-developer-mix-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runner = join(root, "scripts/developer-mix/run.mjs");
  const cli = join(root, "packages/cli/dist/cli/main.mjs");
  for (const [source, destination] of [
    ["../scripts/developer-mix/run.mjs", runner],
    ["../scripts/developer-mix/browser.cjs", join(dirname(runner), "browser.cjs")],
    ["fixtures/developer-mix-groups.mjs", cli],
  ]) {
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(new URL(source, import.meta.url), destination);
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  function run(trial, expectedExit, packages = []) {
    const out = join(root, trial);
    const result = spawnSync(process.execPath, [runner, "--image", "fixture", "--provider", "fixture-provider",
      "--out", out, "--only", "t3code", ...packages.flatMap(path => ["--t3-package", path])],
    { encoding: "utf8", env: { ...env, T3_TRIAL: trial } });
    assert.equal(result.status, expectedExit === 0 ? 0 : 1, result.stderr);
    const report = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
    const read = name => readFileSync(join(out, "outputs/t3code", name), "utf8");
    assert.equal(report.ok, expectedExit === 0);
    assert.equal(report.runs[0].exit, expectedExit);
    assert.deepEqual(report.packages, packages.length ? packages : undefined);
    return { run: report.runs[0], log: read("log"), clone: read("clone"), tests: read("tests"),
      hosts: readFileSync(join(out, "guest/etc/hosts"), "utf8") };
  }

  const initialHosts = "127.0.0.1 localhost\n::1 localhost\n";
  for (const [trial, exit, packages, executed, npmOffline = "true"] of [
    ["loopback-only", 0, [], ["t3code"]],
    ["other-interface", 0, [], ["t3code"]],
    ["down-interface", 0, [], ["t3code"]],
    ["ipv4-egress", 0, [], ["t3code"], "unset"],
    ["ipv6-egress", 0, [], ["t3code"], "unset"],
    ["failed-root", 23, [], ["t3code"]],
    ["failed-package", 1, ["apps/first", "apps/second"], ["first", "second"]],
  ]) {
    const finished = run(trial, exit, packages);
    assert.match(finished.log, /uid=1000/);
    assert.ok(finished.log.includes("npm_config_offline=" + npmOffline + "\n"), finished.log);
    assert.match(finished.log, new RegExp(`T3 stage=tests exit=${exit}\\b`));
    assert.deepEqual([...finished.log.matchAll(/^ran pnpm test in (.+)$/gm)].map(([, directory]) => directory), executed);
    assert.equal(finished.hosts, initialHosts + "127.0.0.1 localhost.\n");
    assert.equal(finished.run.cloneSeconds, 1);
    assert.equal(finished.run.testSeconds, 2);
    assert.equal(finished.run.seconds, 6);
  }

  const failedRestore = run("restore-failure", 19);
  assert.match(failedRestore.log, /T3 stage=restore exit=19\b/);
  assert.equal(failedRestore.run.cloneSeconds, 1);
  assert.equal(failedRestore.run.testSeconds, undefined);
  assert.equal(failedRestore.tests, "");
  assert.doesNotMatch(failedRestore.log, /ran pnpm test/);

  for (const trial of ["non-root", "non-guest"]) {
    const refused = run(trial, 1);
    assert.match(refused.log, /T3 stage=setup exit=1\b/);
    assert.equal(refused.hosts, initialHosts);
    assert.equal(refused.clone, "");
    assert.equal(refused.tests, "");
    assert.doesNotMatch(refused.log, /ran pnpm test/);
  }
});
