import "./private-home.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fleetJobRefusal } from "../scripts/fleet-runner-hook.mjs";

const workflow = readFileSync(new URL("../.github/workflows/unkernel.yml", import.meta.url), "utf8");
const fleet = workflow.match(/^  fleet:\n((?:    .*\n|\n)*)/m)?.[1] ?? "";
const repository = "owner/fabric";
const base = { GITHUB_REPOSITORY: repository, GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/unkernel.yml@refs/heads/main` };
const pullRequest = head => ({ pull_request: { head: { repo: { full_name: head } } } });

test("the fleet runner hook admits main and same-repository pull requests only", () => {
  assert.equal(fleetJobRefusal({ ...base, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" }, {}), undefined);
  assert.equal(fleetJobRefusal({ ...base, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main" }, {}), undefined);
  assert.equal(fleetJobRefusal({ ...base, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/7/merge" },
    pullRequest(repository)), undefined);
  assert.match(fleetJobRefusal({ ...base, GITHUB_EVENT_NAME: "pull_request" }, pullRequest("fork/fabric")),
    /fork\/fabric never reach the fleet/);
  assert.match(fleetJobRefusal({ ...base, GITHUB_EVENT_NAME: "pull_request" }, {}), /unknown repository/);
  assert.match(fleetJobRefusal({ ...base, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/topic" }, {}), /only on main/);
  assert.match(fleetJobRefusal({ ...base, GITHUB_EVENT_NAME: "pull_request_target" }, pullRequest(repository)),
    /pull_request_target events never reach/);
  assert.match(fleetJobRefusal({ ...base, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/other.yml@refs/heads/main` }, {}), /not this repository's unkernel.yml/);
});

test("the fleet job applies the same admission before GitHub assigns it a runner", () => {
  assert.match(fleet, /^    runs-on: \[self-hosted, fabric-fleet\]$/m);
  const condition = fleet.match(/^    if: >-\n((?:      .*\n)+)/m)?.[1].replace(/\s+/g, " ").trim();
  assert.equal(condition, "(github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository) || " +
    "((github.event_name == 'push' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main')");
});

test("the fleet build and its guest fixtures use normal file modes even under a private provider", () => {
  const script = readFileSync(new URL("../scripts/fleet-ci.sh", import.meta.url), "utf8");
  assert.match(script.split("case $mode in")[0], /^umask 022$/m);
});

test("only Fabric workspace commands run on the CI submitter", () => {
  assert.doesNotMatch(fleet, /uses:/);
  const runs = [...fleet.matchAll(/^        run: (.*)$/gm)].map(([, command]) => command);
  assert.ok(runs.length >= 2);
  for (const command of runs) assert.match(command, /^fabric on arm host=linux (?:--workspace fleet-[ab] )+--timeout \d+m -- /);
  assert.match(fleet, /fleet-ci "\$REPO" "\$SHA" gate$/m);
  assert.match(fleet, /--workspace fleet-a --timeout \d+m -- .* span$/m);
});
