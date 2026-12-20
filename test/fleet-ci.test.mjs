import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const workflow = readFileSync(new URL("../.github/workflows/unkernel.yml", import.meta.url), "utf8");
const fleet = workflow.match(/^  fleet:\n((?:    .*\n|\n)*)/m)?.[1] ?? "";
const repository = "owner/fabric";
const base = { GITHUB_REPOSITORY: repository, GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/unkernel.yml@refs/heads/main` };
const pullRequest = head => ({ pull_request: { head: { repo: { full_name: head } } } });

test("the fleet runner hook admits main and same-repository pull requests only", t => {
  const dir = mkdtempSync(join(tmpdir(), "fabric-hook-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "event.json");
  const hook = fileURLToPath(new URL("../scripts/fleet-ci/hook.mjs", import.meta.url));
  function run(name, event, env = {}, refusal) {
    writeFileSync(path, JSON.stringify(event));
    const result = spawnSync(process.execPath, [hook], {
      env: { ...base, GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: path, ...env }, encoding: "utf8",
    });
    assert.equal(result.status, refusal ? 1 : 0, result.stderr);
    if (refusal) assert.match(result.stderr, refusal);
  }
  const main = { GITHUB_REF: "refs/heads/main" };
  run("push", {}, main);
  run("workflow_dispatch", {}, main);
  run("pull_request", pullRequest(repository), { GITHUB_REF: "refs/pull/7/merge" });
  run("pull_request", pullRequest("fork/fabric"), {}, /fork\/fabric never reach the fleet/);
  run("pull_request", {}, {}, /unknown repository/);
  run("push", {}, { GITHUB_REF: "refs/heads/topic" }, /only on main/);
  run("pull_request_target", pullRequest(repository), {}, /pull_request_target events never reach/);
  run("push", {}, { ...main, GITHUB_WORKFLOW_REF: repository + "/.github/workflows/other.yml@refs/heads/main" },
    /not this repository's unkernel.yml/);
});

test("the fleet job applies the same admission before GitHub assigns it a runner", () => {
  assert.match(fleet, /^    runs-on: \[self-hosted, fabric-fleet\]$/m);
  const condition = fleet.match(/^    if: >-\n((?:      .*\n)+)/m)?.[1].replace(/\s+/g, " ").trim();
  assert.equal(condition, "(github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository) || " +
    "((github.event_name == 'push' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main')");
});

test("Linux CI runs in a fresh guest and macOS stays on hosted runners", () => {
  assert.match(fleet, /test -x \/opt\/fabric-ci\/listen\.sh/);
  const listener = readFileSync(new URL("../scripts/fleet-ci/listen.sh", import.meta.url), "utf8");
  const hook = readFileSync(new URL("../scripts/fleet-ci/job-started.sh", import.meta.url), "utf8");
  assert.match(listener, /^exec bin\/Runner\.Listener run --once$/m);
  assert.match(hook, /^rm -f \.credentials \.credentials_rsaparams$/m);
  assert.match(fleet, /NoNewPrivs/);
  assert.match(fleet, /findmnt .*GITHUB_WORKSPACE/);
  assert.match(fleet, /persist-credentials: false/);
  assert.match(fleet, /run: npm test/);
  assert.doesNotMatch(fleet, /--workspace|fabric on|--live|sudo|ssh /);
  assert.match(workflow, /^  mac-helper:\n    runs-on: macos-\d+$/m);
});

test("the runner submits only the registration to a native Linux guest", t => {
  const root = mkdtempSync(join(tmpdir(), "fabric-ci-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of [".runner", ".credentials", ".credentials_rsaparams", ".env", "unrelated"]) {
    writeFileSync(join(root, name), "fixture");
  }
  writeFileSync(join(root, "fabric"), '#!/bin/sh\nprintf "%s\\n" "$@" > args\ntar -tf -\n', { mode: 0o700 });
  const submit = fileURLToPath(new URL("../scripts/fleet-ci/submit.sh", import.meta.url));
  const result = spawnSync("bash", [submit, root, "sha256:" + "a".repeat(64)], {
    cwd: root, env: { PATH: root + ":" + process.env.PATH }, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n"), [".runner", ".credentials", ".credentials_rsaparams"]);
  const args = readFileSync(join(root, "args"), "utf8").trim().split("\n");
  assert.equal(args[0], "run");
  assert.equal(args[args.indexOf("--requires") + 1], "native,host=linux");
  assert.equal(args[args.indexOf("--image") + 1], "sha256:" + "a".repeat(64));
  assert.equal(args[args.indexOf("--network") + 1], "direct");
  assert.ok(args.includes("--no-project") && args.includes("--stdin"));
  assert.equal(args[args.indexOf("--user") + 1], "0:0");
  assert.deepEqual(args.slice(-2), ["--", "/opt/fabric-ci/start.sh"]);
  assert.doesNotMatch(args.join(" "), /--mount|--workspace|--live|--project\b|--on\b/);
});
