import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nativeJobProtocol } from "@fabric/guest/native-job";
import { checkGlibcVersions, isNativeSetupInput } from "../scripts/native-image-check.mjs";
import slotLimits from "../scripts/fleet-ci/coordinator/slots.json" with { type: "json" };
import { chooseRunners, kernelRunner, placesTaken } from "../scripts/fleet-ci/routing.mjs";

const workflow = readFileSync(new URL("../.github/workflows/unkernel.yml", import.meta.url), "utf8");
const fleet = workflow.match(/^  fleet:\n((?:    .*\n|\n)*)/m)?.[1] ?? "";
const repository = "owner/fabric";
const base = { GITHUB_REPOSITORY: repository, GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/unkernel.yml@refs/heads/main` };
const pullRequest = head => ({ pull_request: { head: { repo: { full_name: head } } } });

test("both runner architectures use the same pinned Ubuntu 26.04 base", () => {
  const dockerfile = readFileSync(new URL("../scripts/fleet-ci/Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile.match(/^FROM .+$/gm).at(-1), /^FROM ubuntu:26\.04@sha256:[a-f0-9]{64}$/);
});

test("the Linux release checks the glibc requirements of each helper", () => {
  const versions = (...names) => names.map(name => "  0x0010:   Name: " + name + "  Flags: none  Version: 3").join("\n");
  for (const file of ["fabric-rdma", "fabric-peer-link.node"]) {
    checkGlibcVersions(file, versions("GLIBC_2.9", "GLIBC_2.17", "GLIBC_2.35", "OPENSSL_3.0.0"));
    for (const name of ["GLIBC_2.35.1", "GLIBC_2.36", "GLIBC_2.38", "GLIBC_3.0", "GLIBC_PRIVATE", "GLIBC_ABI_DT_RELR"]) {
      assert.throws(() => checkGlibcVersions(file, versions("GLIBC_2.17", name, "GLIBC_2.34")),
        { message: file + ": " + name + " is incompatible with glibc 2.35" });
    }
    for (const output of ["", "No version information found in this file.", versions("OPENSSL_3.0.0")]) {
      assert.throws(() => checkGlibcVersions(file, output), /missing glibc version requirements/);
    }
  }
});

function runnerHook(t, policy) {
  const dir = mkdtempSync(join(tmpdir(), "fabric-hook-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "event.json");
  const approval = join(dir, "policy");
  if (policy !== undefined) writeFileSync(approval, policy + "\n");
  const hook = fileURLToPath(new URL("../scripts/fleet-ci/hook.mjs", import.meta.url));
  return function run(name, event, env = {}, refusal) {
    writeFileSync(path, JSON.stringify(event));
    const result = spawnSync(process.execPath, [hook, approval], {
      env: { ...base, GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: path, ...env }, encoding: "utf8",
    });
    assert.equal(result.status, refusal ? 1 : 0, result.stderr);
    if (refusal) assert.match(result.stderr, refusal);
  };
}

test("the fleet runner hook admits main and same-repository pull requests only", t => {
  const run = runnerHook(t, "fabric");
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

test("a dedicated listener admits only its baked manual workflow, repository, branch and job", t => {
  const repo = "owner/project";
  const workflow = `${repo}/.github/workflows/fabric-pilot.yml@refs/heads/master`;
  const run = runnerHook(t, `${workflow}#benchmark-harness`);
  const event = { repository: { full_name: repo } };
  const env = { GITHUB_REPOSITORY: repo, GITHUB_REF: "refs/heads/master", GITHUB_WORKFLOW_REF: workflow, GITHUB_JOB: "benchmark-harness" };
  const refused = /only its approved manual workflow/;
  run("workflow_dispatch", event, env);
  for (const name of ["pull_request", "pull_request_target", "workflow_call", "push"]) run(name, event, env, refused);
  run("workflow_dispatch", {}, env, refused);
  for (const change of [{ GITHUB_JOB: "release" }, { GITHUB_REPOSITORY: "fork/project" }, { GITHUB_REF: "refs/heads/topic" },
    { GITHUB_WORKFLOW_REF: workflow.replace("master", "main") }, { GITHUB_WORKFLOW_REF: workflow.replace("pilot", "other") }]) {
    run("workflow_dispatch", event, { ...env, ...change }, refused);
  }
  run("workflow_dispatch", event, { ...base, GITHUB_REF: "refs/heads/main" }, refused);
  runnerHook(t, "fabric")("workflow_dispatch", event, env, /unkernel/);
  runnerHook(t, undefined)("workflow_dispatch", event, env, /cannot read/);
  runnerHook(t, "")("workflow_dispatch", event, env, refused);
});

test("the Mac runner hook admits only the route and helper jobs of a same-repository pull request", t => {
  const run = runnerHook(t, "fabric-mac");
  const helper = { GITHUB_JOB: "mac-helper" };
  run("pull_request", pullRequest(repository), helper);
  run("pull_request", pullRequest(repository), { GITHUB_JOB: "route" });
  run("pull_request", pullRequest("fork/fabric"), helper, /never reach the fleet/);
  run("pull_request", pullRequest(repository), { GITHUB_JOB: "checks" }, /only the route and mac-helper jobs/);
  for (const name of ["push", "workflow_dispatch"]) run(name, {}, { ...helper, GITHUB_REF: "refs/heads/main" }, /only the route and mac-helper jobs/);
  run("pull_request", pullRequest(repository), { ...helper, GITHUB_WORKFLOW_REF: repository + "/.github/workflows/other.yml@refs/heads/main" },
    /not this repository's unkernel.yml/);
});

test("only a same-repository pull request asks for the Mac runner", () => {
  const internal = "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository";
  for (const [job, fallback] of [["route", "ubuntu-26.04"], ["mac-helper", "macos-26"]]) {
    assert.ok(workflow.includes(`
  ${job}:
    runs-on: \${{ ${internal} && vars.FABRIC_MAC_RUNNER || '${fallback}' }}
`), job);
  }
  assert.equal(workflow.match(/FABRIC_MAC_RUNNER/g).length, 2);
});

test("a Mac CI job cannot read its owner's files, signal other processes or write outside its directory", {
  skip: process.platform !== "darwin" && "needs macOS",
}, t => {
  const root = mkdtempSync("/Users/Shared/fabric-mac-job-");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "fabric-mac-home-")));
  t.after(() => { for (const path of [root, home]) rmSync(path, { recursive: true, force: true }); });
  writeFileSync(join(home, "secret"), "private");
  const profile = fileURLToPath(new URL("../scripts/fleet-ci/mac-runner.sb", import.meta.url));
  const run = script => spawnSync("sandbox-exec", ["-D", `HOME=${home}`, "-D", `ROOT=${root}`, "-f", profile, "/bin/sh", "-c", script],
    { cwd: root, encoding: "utf8" });
  const allowed = run("echo built > result && cat result");
  assert.equal(allowed.stdout, "built\n", allowed.stderr);
  for (const script of [`cat '${home}/secret'`, `ls '${home}'`, `echo x > '${home}/new'`, "ls /private/tmp", "ls /Volumes",
    `kill -0 ${process.pid}`]) {
    const refused = run(script);
    assert.notEqual(refused.status, 0, script);
    assert.equal(refused.stdout, "", script);
  }
});

test("the fleet job applies the same admission before GitHub assigns it a runner", () => {
  assert.match(fleet, /needs\.route\.outputs\.fleet/);
  const condition = fleet.match(/^    if: >-\n((?:      .*\n)+)/m)?.[1].replace(/\s+/g, " ").trim();
  assert.equal(condition, "${{ !cancelled() && ( (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository) || " +
    "((github.event_name == 'push' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main')) }}");
});

test("Linux CI runs in a fresh guest and no Linux job waits for the macOS helper", () => {
  assert.match(fleet, /test -x \/opt\/fabric-ci\/listen\.sh/);
  const listener = readFileSync(new URL("../scripts/fleet-ci/listen.sh", import.meta.url), "utf8");
  const hook = readFileSync(new URL("../scripts/fleet-ci/job-started.sh", import.meta.url), "utf8");
  assert.match(listener, /^tar -xf - \.runner \.credentials \.credentials_rsaparams$/m);
  assert.match(listener, /^  sleep 5m$/m);
  assert.doesNotMatch(listener, /JITCONFIG/);
  assert.match(listener, /^exec bin\/Runner\.Listener run --once$/m);
  assert.match(hook, /^rm -f \.credentials \.credentials_rsaparams$/m);
  assert.match(fleet, /NoNewPrivs/);
  assert.match(fleet, /findmnt .*GITHUB_WORKSPACE/);
  assert.match(fleet, /persist-credentials: false/);
  assert.match(fleet, /run: npm test/);
  assert.doesNotMatch(fleet, /--workspace|fabric on|--live|sudo|ssh /);
  assert.deepEqual([...workflow.matchAll(/^    needs: .*mac-helper.*$/gm)].map(match => match[0].trim()),
    ["needs: [kernel, mac-helper, linux-helpers, image]"]);
});

test("self-hosted Linux checks report the architecture and verify runner isolation before checkout", () => {
  const checks = workflow.match(/^  checks:\n((?:    .*\n|\n)*)/m)?.[1] ?? "";
  const beforeCheckout = checks.split("uses: actions/checkout@")[0];
  assert.match(beforeCheckout, /if: runner\.environment == 'self-hosted'\n +run: \|/);
  for (const command of [
    "uname -m",
    'test "$(id -u)" != 0',
    "test ! -e /var/run/docker.sock",
    'test ! -e "$HOME/.credentials"',
    'test ! -e "$HOME/.credentials_rsaparams"',
  ]) {
    assert.ok(beforeCheckout.includes(`          ${command}\n`), `the checks job runs ${command} before checkout`);
  }
});

const armLabel = "fabric-jit-arm64";
const x64Label = "fabric-jit-x64";
const snapshot = (at, arm, x64) => JSON.stringify({ at, free: { [armLabel]: arm, [x64Label]: x64 } });
const hosted = { fleet: "ubuntu-24.04-arm", helpers: "ubuntu-26.04-arm", checks: "ubuntu-26.04", warmKernel: "ubuntu-26.04-arm" };

test("each initial PR route consumes one slot from a fresh capacity snapshot", () => {
  const now = 1_000_000;
  const internal = { internal: true };
  for (const input of [undefined, "broken", "null", "{}", snapshot(now - 180_000, 4, 2), snapshot(now + 1, 4, 2),
    snapshot(now, slotLimits[armLabel] + 1, 1), snapshot(now, 1, slotLimits[x64Label] + 1), snapshot(now, 1, -1), snapshot(now, 1.5, 2), snapshot(now, "1", 2), snapshot(now, null, 2),
    JSON.stringify({ at: now, free: { [armLabel]: 1, unknown: 0 } }),
    JSON.stringify({ at: now, free: { [armLabel]: 1, [x64Label]: 2, unknown: 0 } }),
    JSON.stringify({ at: now, free: { [armLabel]: 1, [x64Label]: 2 }, extra: true })]) {
    assert.deepEqual(chooseRunners(input, internal, now), hosted);
  }
  assert.deepEqual(chooseRunners(snapshot(now, slotLimits[armLabel], slotLimits[x64Label]), internal, now), {
    fleet: armLabel, helpers: armLabel, checks: x64Label, warmKernel: armLabel,
  });
  assert.deepEqual(chooseRunners(snapshot(now, 1, 1), internal, now), { ...hosted, helpers: armLabel, checks: x64Label });
  assert.deepEqual(chooseRunners(snapshot(now, 1, 0), internal, now), { ...hosted, checks: armLabel });
  assert.deepEqual(chooseRunners(snapshot(now, 0, 2), internal, now), { ...hosted, checks: x64Label, fleet: x64Label });
  assert.deepEqual(chooseRunners(snapshot(now, 1, 2), internal, now), {
    ...hosted, checks: x64Label, helpers: armLabel, fleet: x64Label,
  });
  assert.deepEqual(chooseRunners(snapshot(now, 2, 2), internal, now), {
    fleet: armLabel, helpers: armLabel, checks: x64Label, warmKernel: x64Label,
  });
  assert.deepEqual(chooseRunners(snapshot(now, 3, 2), internal, now), {
    fleet: armLabel, helpers: armLabel, checks: x64Label, warmKernel: armLabel,
  });
  assert.deepEqual(chooseRunners(snapshot(now, 4, 2), {}, now), hosted);
  assert.deepEqual(chooseRunners(snapshot(now, 4, 2), { main: true }, now), { ...hosted, fleet: armLabel });
  assert.deepEqual(chooseRunners(snapshot(now, 0, 2), { main: true }, now), { ...hosted, fleet: x64Label });
});

const none = { [armLabel]: 0, [x64Label]: 0 };

test("with no free slot a job waits for a place, only while the count is fresh, valid and not taken", () => {
  const now = 1_000_000;
  const full = snapshot(now, 0, 0);
  const route = (capacity, places, policy = { internal: true }, taken = none) => chooseRunners(capacity, { ...policy, places, taken }, now);
  const allFleet = { fleet: armLabel, helpers: armLabel, checks: x64Label, warmKernel: x64Label };
  assert.deepEqual(route(full, snapshot(now, 2, 2)), allFleet);
  assert.deepEqual(route(full, snapshot(now, 0, 1)), { ...hosted, checks: x64Label });
  assert.deepEqual(route(snapshot(now, 1, 0), snapshot(now, 1, 2)), { ...hosted, checks: armLabel, fleet: x64Label, warmKernel: x64Label });
  // An unusable free count does not hide good places.
  assert.deepEqual(route(undefined, snapshot(now, 2, 2)), allFleet);
  for (const missing of [undefined, "", "broken", "null", full]) assert.deepEqual(route(full, missing), hosted);
  for (const unusable of [snapshot(now - 180_000, 2, 2), snapshot(now + 1, 2, 2), snapshot(now, slotLimits[armLabel] + 1, 1),
    snapshot(now, 1, slotLimits[x64Label] + 1), snapshot(now, -1, 2), snapshot(now, 1.5, 2)]) {
    assert.deepEqual(route(full, unusable), hosted);
  }
  assert.deepEqual(route(full, snapshot(now, 2, 2), {}), hosted);
  assert.deepEqual(route(full, snapshot(now, 2, 2), { main: true }), { ...hosted, fleet: armLabel });
  assert.deepEqual(route(full, snapshot(now, 1, 0), { internal: true, smoke: true }), { arm: armLabel, x64: "ubuntu-24.04" });
  // Jobs that already wait use up places, and free slots with them.
  assert.deepEqual(route(full, snapshot(now, 3, 2), undefined, { [armLabel]: 2, [x64Label]: 5 }), { ...hosted, checks: armLabel });
  assert.deepEqual(route(snapshot(now, 2, 0), snapshot(now, 4, 0), undefined, { [armLabel]: 4, [x64Label]: 0 }), hosted);
  // Without the waiting count, or from a coordinator that publishes no places, only free slots are used.
  assert.deepEqual(chooseRunners(full, { internal: true, places: snapshot(now, 8, 6) }, now), hosted);
  assert.deepEqual(route(snapshot(now, 1, 0), undefined), { ...hosted, checks: armLabel });
});

test("runs that route from the same snapshot never send a pool more jobs than it has places", () => {
  const now = 1_000_000;
  const job = (name, status, label) => ({ name, status, labels: [label] });
  for (const [arm, x64, freeArm, freeX64] of [[8, 6, 0, 0], [8, 6, 8, 6], [3, 1, 1, 0], [8, 0, 2, 0]]) {
    for (const visible of [true, false]) {
      const runs = Array.from({ length: 6 }, (_, i) => ({ id: 100 + i, jobs: [job("route", "in_progress", "fabric-macos-arm64")] }));
      const sent = { [armLabel]: 0, [x64Label]: 0 };
      for (const run of runs) {
        const { checks, helpers, fleet, warmKernel } = chooseRunners(snapshot(now, freeArm, freeX64),
          { internal: true, places: snapshot(now, arm, x64), taken: placesTaken(runs, run.id) }, now);
        for (const label of [checks, helpers, fleet, warmKernel]) if (label in sent) sent[label]++;
        // Its jobs appear at GitHub before the next run routes, or only after all six have.
        if (visible) run.jobs.push(job("checks", "queued", checks), job("linux-helpers", "queued", helpers), job("fleet", "queued", fleet), job("kernel", "queued", warmKernel));
      }
      assert.ok(sent[armLabel] <= arm && sent[x64Label] <= x64, JSON.stringify({ arm, x64, visible, sent }));
      assert.ok(sent[armLabel] > 0);
    }
  }
  // Running jobs, hosted jobs and later runs take no place.
  assert.deepEqual(placesTaken([{ id: 1, jobs: [job("checks", "in_progress", x64Label), job("fleet", "queued", "ubuntu-24.04-arm")] }, { id: 3, jobs: [] }], 2), none);
});

test("the router counts waiting jobs at GitHub, retries a failed read and otherwise uses free slots only", async t => {
  const dir = mkdtempSync(join(tmpdir(), "fabric-routing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let failures = 0;
  const server = createServer((request, response) => {
    assert.equal(request.headers.authorization, "Bearer token");
    if (failures-- > 0) { response.writeHead(502).end(); return; }
    const jobs = [{ name: "checks", status: "queued", labels: [x64Label] }];
    response.end(JSON.stringify(request.url.includes("/jobs?") ? { jobs } : { workflow_runs: request.url.includes("status=queued") ? [{ id: 5 }] : [] }));
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  async function route() {
    const output = join(dir, "output");
    rmSync(output, { force: true });
    const child = spawn(process.execPath, [fileURLToPath(new URL("../scripts/fleet-ci/routing.mjs", import.meta.url)), "--smoke"], { stdio: "ignore", env: {
      INTERNAL_PR: "true", GITHUB_OUTPUT: output, GITHUB_RUN_ID: "9", GITHUB_TOKEN: "token", GITHUB_REPOSITORY: repository,
      GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, FABRIC_RUNNERS: snapshot(Date.now(), 0, 0), FABRIC_PLACES: snapshot(Date.now(), 1, 1) } });
    assert.deepEqual(await once(child, "exit"), [0, null]);
    return readFileSync(output, "utf8").trim().split("\n");
  }
  // One job already waits for the only x64 place.
  assert.deepEqual(await route(), [`arm=${armLabel}`, "x64=ubuntu-24.04"]);
  failures = 1;
  assert.deepEqual(await route(), [`arm=${armLabel}`, "x64=ubuntu-24.04"]);
  failures = Infinity;
  assert.deepEqual(await route(), ["arm=ubuntu-24.04-arm", "x64=ubuntu-24.04"]);
});

test("portable jobs can use either architecture without spending any slot twice", () => {
  for (let arm = 0; arm <= slotLimits[armLabel]; arm++) {
    for (let x64 = 0; x64 <= slotLimits[x64Label]; x64++) {
      const routes = chooseRunners(snapshot(1, arm, x64), { internal: true }, 1);
      const labels = Object.values(routes);
      const armUsed = labels.filter(label => label === armLabel).length;
      const x64Used = labels.filter(label => label === x64Label).length;
      assert.ok(armUsed <= arm && x64Used <= x64);
      // Only an ARM64 slot can run the helpers, so x64 serves at most three of the four jobs.
      assert.equal(armUsed + x64Used, Math.min(arm + Math.min(x64, 3), 4));
      assert.notEqual(routes.helpers, x64Label);
    }
  }
});

test("only a Docker build or an unavailable guest needs a hosted kernel job", () => {
  const warm = { wasm: true, arm: true, largePages: true, x64: true };
  for (const [arm, x64, expected] of [[0, 0, "ubuntu-26.04-arm"], [4, 0, armLabel], [2, 2, x64Label], [3, 2, armLabel]]) {
    const routes = chooseRunners(snapshot(1, arm, x64), { internal: true }, 1);
    assert.equal(kernelRunner(routes, warm), expected);
    for (const key of Object.keys(warm)) {
      assert.equal(kernelRunner(routes, { ...warm, [key]: false }), key === "x64" ? "ubuntu-26.04" : "ubuntu-26.04-arm");
    }
    assert.equal(kernelRunner(routes, { ...warm, arm: false, x64: false }), "ubuntu-26.04-arm");
  }
});

test("a job that can run on a Fabric runner stops within the 35-minute job limit there", () => {
  const jobs = workflow.split("\njobs:\n")[1].split(/\n  (?=[a-z-]+:\n)/).map(job => job.replace(/^ +/, ""));
  const routed = jobs.filter(job => /\n    runs-on: .*needs\.[a-z-]+\.outputs/.test(job));
  assert.deepEqual(routed.map(job => job.split(":")[0]), ["checks", "fleet", "kernel", "smoke", "linux-helpers"]);
  for (const job of routed) {
    const timeout = job.match(/\n    timeout-minutes: (.+)/)?.[1];
    if (job.startsWith("kernel:")) {
      assert.equal(timeout, "${{ startsWith(needs.route.outputs.kernel, 'fabric-jit-') && 35 || 360 }}");
      assert.equal(chooseRunners(snapshot(1, 4, 2), { internal: true }, 1).warmKernel.startsWith("fabric-jit-"), true);
    } else assert.ok(Number(timeout) >= 1 && Number(timeout) <= 35, job.split(":")[0] + " has timeout " + timeout);
  }
});

test("the demo smokes keep their Fabric home on the runner's work disk", () => {
  const start = readFileSync(new URL("../scripts/fleet-ci/start.sh", import.meta.url), "utf8");
  assert.match(start, /\n    mount --bind \/mnt\/jobs \/home\/runner\/_work\n/);
  const smoke = workflow.split("\n  smoke:\n")[1].split("\n  mac-helper:\n")[0];
  assert.match(smoke, /\n      - if: matrix\.arch == 'x64'\n        env:\n          FABRIC_HOME: \$\{\{ runner\.temp \}\}\/fabric-home\n        run: npm run test:demos\n/);
});

test("the router emits fresh smoke outputs and keeps fork and main smoke jobs hosted", t => {
  const dir = mkdtempSync(join(tmpdir(), "fabric-routing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../scripts/fleet-ci/routing.mjs", import.meta.url));
  const output = join(dir, "output");
  function run(policy, capacity, ...args) {
    rmSync(output, { force: true });
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: dir, env: {
        ...policy, FABRIC_RUNNERS: capacity, GITHUB_OUTPUT: output,
        WASM_READY: "true", ARM_READY: "true", LARGE_PAGES_READY: "true", X64_READY: "true",
      }, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map(line => line.split("=")));
  }
  const internal = { INTERNAL_PR: "true" };
  const main = { MAIN_FLEET: "true" };
  const fresh = snapshot(Date.now(), 0, 1);
  const smoke = { arm: "ubuntu-24.04-arm", x64: "ubuntu-24.04" };
  assert.deepEqual(run(internal, fresh, "--smoke"), { ...smoke, x64: x64Label });
  assert.deepEqual(run(internal, snapshot(Date.now(), 1, 0), "--smoke"), { ...smoke, arm: armLabel });
  assert.deepEqual(run({}, fresh, "--smoke"), smoke);
  assert.deepEqual(run(main, fresh, "--smoke"), smoke);
  assert.deepEqual(run(internal, snapshot(0, 4, 2), "--smoke"), smoke);
  assert.deepEqual(run(internal, snapshot(Date.now(), 1, slotLimits[x64Label] + 1), "--smoke"), smoke);
  assert.deepEqual(run(internal, snapshot(Date.now(), slotLimits[armLabel] + 1, 1), "--smoke"), smoke);
  assert.deepEqual(run(internal, fresh), { fleet: hosted.fleet, helpers: hosted.helpers, checks: x64Label, kernel: hosted.warmKernel });
});

test("PR checks keep independent failure results and recheck the smoke labels after the image builds", () => {
  assert.equal(workflow.match(/environment:\n +name: fabric-ci-routing\n +deployment: false/g)?.length, 2);
  assert.equal(workflow.match(/FABRIC_RUNNERS: \$\{\{ vars\.FABRIC_RUNNER_CAPACITY \}\}\n +FABRIC_PLACES: \$\{\{ vars\.FABRIC_RUNNER_PLACES \}\}\n +GITHUB_TOKEN: \$\{\{ github\.token \}\}/g)?.length, 2);
  const kernel = workflow.split("\n  kernel:\n")[1].split("\n  smoke:\n")[0];
  assert.match(kernel, /wasm: \$\{\{ steps\.upload\.outcome \}\}/);
  assert.match(kernel, /- id: upload\n +uses: actions\/upload-artifact@[^\n]+\n +with:\n +name: subtree-kernel/);
  const images = [...kernel.matchAll(/- if: \$\{\{ !cancelled\(\) && github\.event_name == 'pull_request' && steps\.sources\.outcome == 'success' \}\}\n +uses: \.\/\.github\/actions\/pr-image\n +with:\n +variant: (\S+)/g)];
  assert.deepEqual(images.map(match => match[1]), ["arm64", "arm64-64k", "x86_64"]);
  assert.ok(kernel.indexOf("node scripts/fleet-ci/routing.mjs --smoke") > images.at(-1).index);
  assert.match(workflow, /smoke:\n    needs: kernel\n[^]*?runs-on: .*needs\.kernel\.outputs\[matrix\.arch\]/);
  assert.match(workflow, /needs\.route\.outputs\.kernel \|\| 'ubuntu-26\.04-arm'/);
  assert.match(workflow, /needs\.route\.outputs\.checks \|\| 'ubuntu-26\.04'/);
  assert.match(workflow, /needs\.route\.outputs\.helpers \|\| 'ubuntu-26\.04-arm'/);
  assert.match(workflow, /MAIN_FLEET: .*github\.event_name == 'push' .*github\.event_name == 'workflow_dispatch'.*refs\/heads\/main/);
  assert.match(workflow, /working-directory: scripts\/fleet-ci\/coordinator\n +env:\n +GOTOOLCHAIN: go1\.27\.4\n +run: go test -mod=readonly -race/);
  assert.match(fleet, /needs\.route\.outputs\.fleet \|\| 'ubuntu-24\.04-arm'/);
});

const submitScript = fileURLToPath(new URL("../scripts/fleet-ci/submit.sh", import.meta.url));
const pilotUnit = readFileSync(new URL("../scripts/fleet-ci/fabric-pr@.service", import.meta.url), "utf8");
const submitBackoff = Number(/^backoff=(\d+)$/m.exec(readFileSync(submitScript, "utf8"))?.[1]);
const stubSleep = root => writeFileSync(join(root, "sleep"), '#!/bin/sh\necho "$1" >> sleeps\n', { mode: 0o700 });
const sleeps = root => existsSync(join(root, "sleeps")) ? readFileSync(join(root, "sleeps"), "utf8").trim().split("\n").map(Number) : [];
const registrationFixture = t => {
  const root = mkdtempSync(join(tmpdir(), "fabric-pilot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of [".runner", ".credentials", ".credentials_rsaparams"]) writeFileSync(join(root, file), "fixture");
  stubSleep(root);
  return root;
};
const submitIn = (root, env = {}) => spawnSync("bash", [submitScript, root, "sha256:" + "c".repeat(64)], {
  cwd: root, env: { PATH: root + ":" + process.env.PATH, ...env }, encoding: "utf8",
});
const receipt = 'fabric: receipt {"kind":"guest"}';
const exitLine = status => `fabric: exit ${status} · seed native-vm · 1.2 s · fabric explain 1a2b3c4d`;

test("the pilot unit restarts within seconds and leaves the failure pause to the submitter", () => {
  const seconds = Number(/^RestartSec=(\d+)$/m.exec(pilotUnit)?.[1]);
  assert.ok(seconds >= 1 && seconds <= 10, "a clean exit restarts within seconds");
  assert.match(pilotUnit, /^Restart=always$/m);
  assert.match(pilotUnit, /^ExecStart=\/usr\/bin\/flock --nonblock --no-fork /m);
  assert.match(pilotUnit, /^KillMode=control-group$/m);
  assert.match(pilotUnit, /^KillSignal=SIGINT$/m);
  assert.match(pilotUnit, /^TimeoutStopSec=90$/m);
  assert.equal(seconds + submitBackoff, 60);
  const pre = /^ExecStartPre=\/bin\/sh -c '(.*)'$/m.exec(pilotUnit)?.[1] ?? assert.fail(pilotUnit);
  assert.equal(seconds + Number(/\{ sleep (\d+); exit 1; \}$/.exec(pre)?.[1]), 60);
  assert.match(pre, /^\/usr\/bin\/systemctl --user is-active --quiet fabric\.service \|\| /);
});

test("the runner submits only the registration to a native Linux guest", t => {
  const root = mkdtempSync(join(tmpdir(), "fabric-ci-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of [".runner", ".credentials", ".credentials_rsaparams", ".env", "unrelated"]) {
    writeFileSync(join(root, name), "fixture");
  }
  writeFileSync(join(root, "fabric"), '#!/bin/sh\nprintf "%s\\n" "$@" > args\ntar -tf -\n', { mode: 0o700 });
  stubSleep(root);
  const submit = fileURLToPath(new URL("../scripts/fleet-ci/submit.sh", import.meta.url));
  const result = spawnSync("bash", [submit, root, "sha256:" + "a".repeat(64)], {
    cwd: root, env: { PATH: root + ":" + process.env.PATH }, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n"), [".runner", ".credentials", ".credentials_rsaparams"]);
  const args = readFileSync(join(root, "args"), "utf8").trim().split("\n");
  assert.equal(args[0], "run");
  assert.equal(args[args.indexOf("--platform") + 1], "linux/arm64");
  const submitFor = platform => spawnSync("bash", [submit, root, "sha256:" + "a".repeat(64), platform], {
    cwd: root, env: { PATH: root + ":" + process.env.PATH }, encoding: "utf8",
  });
  assert.equal(submitFor("amd64").status, 0);
  assert.match(readFileSync(join(root, "args"), "utf8"), /^linux\/amd64$/m);
  assert.equal(existsSync(join(root, "sleeps")), false, "a clean exit restarts without a pause");
  assert.equal(submitFor("unsupported").status, 2);
  assert.deepEqual(sleeps(root), [submitBackoff]);
  assert.equal(args[args.indexOf("--requires") + 1], "native,host=linux");
  assert.equal(args[args.indexOf("--image") + 1], "sha256:" + "a".repeat(64));
  assert.equal(args[args.indexOf("--network") + 1], "direct");
  assert.ok(args.includes("--no-project") && args.includes("--stdin"));
  assert.equal(args[args.indexOf("--user") + 1], "0:0");
  assert.deepEqual(args.slice(-2), ["--", "/opt/fabric-ci/start.sh"]);
  assert.doesNotMatch(args.join(" "), /--mount|--workspace|--live|--project\b|--on\b/);
});

test("a lost listener holds its registration across restarts until the guest lifetime has elapsed", t => {
  const root = registrationFixture(t);
  writeFileSync(join(root, "fabric"), `#!/bin/sh
cat >/dev/null
echo run >> calls
echo "fabric: exit 0 · untrusted guest output" >&2
echo "fabric: $OUTCOME · listener" >&3
exit 1
`, { mode: 0o700 });
  const run = outcome => submitIn(root, { OUTCOME: outcome });
  const calls = () => readFileSync(join(root, "calls"), "utf8").trim().split("\n").length;
  for (const outcome of ["refused", "queued", "exit 1", "lost"]) assert.equal(run(outcome).status, 1);
  assert.equal(calls(), 4);
  assert.match(run("exit 1").stderr, /exit unconfirmed/);
  assert.match(run("exit 1").stderr, /exit unconfirmed/);
  assert.equal(calls(), 4);
  utimesSync(join(root, ".fabric-hold"), 1, 1);
  assert.equal(run("unknown").status, 1);
  assert.equal(calls(), 5);
  assert.match(run("exit 1").stderr, /exit unconfirmed/);
  assert.equal(calls(), 5);
  assert.deepEqual(sleeps(root), Array(8).fill(submitBackoff));
});

test("a clean listener exit restarts at once and leaves nothing to hold", t => {
  const root = registrationFixture(t);
  writeFileSync(join(root, "fabric"), `#!/bin/sh
cat >/dev/null
echo run >> calls
echo '${receipt}' >&3
echo '${exitLine(0)}' >&3
`, { mode: 0o700 });
  for (const run of [1, 2, 3]) {
    const result = submitIn(root);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(root, "calls"), "utf8").trim().split("\n").length, run);
  }
  assert.deepEqual(sleeps(root), []);
  assert.equal(existsSync(join(root, ".fabric-report")), false);
  assert.equal(existsSync(join(root, ".fabric-hold")), false);
  assert.equal(readFileSync(join(root, ".runner"), "utf8"), "fixture");
});

test("a report ends with the exit line after the receipt, and only a final exit line is trusted", t => {
  const root = registrationFixture(t);
  writeFileSync(join(root, "fabric"), `#!/bin/sh
cat >/dev/null
echo run >> calls
echo '${receipt}' >&3
[ -z "$EXIT_LINE" ] || echo "$EXIT_LINE" >&3
exit "\${STATUS:-1}"
`, { mode: 0o700 });
  const calls = () => readFileSync(join(root, "calls"), "utf8").trim().split("\n").length;
  const confirmed = submitIn(root, { EXIT_LINE: exitLine(7), STATUS: "7" });
  assert.equal(confirmed.status, 7);
  assert.match(confirmed.stderr, /fabric: receipt /);
  assert.equal(existsSync(join(root, ".fabric-report")), false);
  assert.equal(submitIn(root, { EXIT_LINE: exitLine(7), STATUS: "7" }).status, 7);
  assert.equal(calls(), 2);
  assert.equal(submitIn(root).status, 1);
  assert.equal(readFileSync(join(root, ".fabric-report"), "utf8"), receipt + "\n");
  assert.match(submitIn(root).stderr, /exit unconfirmed/);
  assert.equal(calls(), 3);
  assert.deepEqual(sleeps(root), Array(4).fill(submitBackoff));
});

test("an explicit stop ends the submission without the failure pause", async t => {
  const root = registrationFixture(t);
  writeFileSync(join(root, "fabric"), `#!/bin/sh
trap 'echo "${exitLine(130)}" >&3; exit 130' INT
cat >/dev/null
/bin/sh -c 'echo started >&2; exec /bin/sleep 600'
`, { mode: 0o700 });
  const child = spawn("bash", [submitScript, root, "sha256:" + "d".repeat(64)], {
    cwd: root, env: { PATH: root + ":" + process.env.PATH }, detached: true, stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} });
  let stderr = "";
  const started = new Promise(resolve => child.stderr.on("data", chunk => {
    stderr += chunk;
    if (stderr.includes("started\n")) resolve();
  }));
  const closed = once(child, "close");
  await Promise.race([started, closed.then(() => assert.fail(stderr || "listener exited before startup"))]);
  process.kill(-child.pid, "SIGINT");
  const [code] = await closed;
  assert.equal(code, 130);
  assert.deepEqual(sleeps(root), []);
  assert.equal(existsSync(join(root, ".fabric-report")), false, "the exit the guest reported is confirmed");
});

test("the PR image check accepts each production variant and rejects damaged or stale artifacts", t => {
  const root = mkdtempSync(join(tmpdir(), "fabric-pr-image-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const command = fileURLToPath(new URL("../scripts/fleet-ci/check-image.mjs", import.meta.url));
  const recipe = fileURLToPath(new URL("../native/vm-image/", import.meta.url));
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  const sources = {};
  for (const file of globSync("**/*", { cwd: recipe })) {
    if (isNativeSetupInput(file) && statSync(join(recipe, file)).isFile()) {
      sources[file] = digest(readFileSync(join(recipe, file)));
    }
  }
  for (const variant of ["arm64", "arm64-64k", "x86_64"]) {
    const directory = join(root, "native-assets/images", variant);
    mkdirSync(directory, { recursive: true });
    const kernel = variant === "x86_64" ? "bzImage" : "Image";
    const initramfs = "initramfs.cpio.gz";
    const files = {};
    for (const name of [kernel, initramfs]) {
      writeFileSync(join(directory, name), name);
      files[name] = { bytes: name.length, sha256: digest(name) };
    }
    const check = overrides => {
      writeFileSync(join(directory, "manifest.json"), JSON.stringify({
        format: 1, architecture: variant === "x86_64" ? "amd64" : "arm64",
        pageSize: variant === "arm64-64k" ? 65536 : 4096,
        agentProtocol: nativeJobProtocol, sources, kernel, initramfs, files, ...overrides,
      }));
      return spawnSync(process.execPath, [command, variant], { cwd: root, encoding: "utf8" });
    };
    const valid = check({});
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(check({ agentProtocol: nativeJobProtocol + 1 }).status, 1);
    assert.equal(check({ sources: { ...sources, Dockerfile: "stale" } }).status, 1);
    writeFileSync(join(directory, initramfs), "x".repeat(initramfs.length));
    assert.equal(check({}).status, 1);
  }
});
