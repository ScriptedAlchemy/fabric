import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nativeJobProtocol } from "@fabric/guest/native-job";
import { checkGlibcVersions, isNativeSetupInput } from "../scripts/native-image-check.mjs";
import { readyLabels } from "../scripts/fleet-ci/availability.mjs";
import { chooseRunners } from "../scripts/fleet-ci/routing.mjs";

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

test("the fleet job applies the same admission before GitHub assigns it a runner", () => {
  assert.equal(fleet.match(/^    runs-on: (.+)$/m)?.[1],
    "${{ github.event_name == 'pull_request' && (needs.mac-helper.outputs.fleet || 'ubuntu-24.04-arm') || 'fabric-fleet' }}");
  const condition = fleet.match(/^    if: >-\n((?:      .*\n)+)/m)?.[1].replace(/\s+/g, " ").trim();
  assert.equal(condition, "${{ !cancelled() && ( (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository) || " +
    "((github.event_name == 'push' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main')) }}");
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

function linuxRunner(arch, ...labels) {
  return {
    status: "online", busy: false,
    labels: ["self-hosted", "Linux", arch, ...labels].map(name => ({ name })),
  };
}

const armRunner = linuxRunner("ARM64", "fabric-linux", "fabric-linux-arm64");
const x64Runner = linuxRunner("X64", "fabric-linux", "fabric-linux-x64");
const fleetRunner = linuxRunner("ARM64", "fabric-fleet");
const armPinOnly = linuxRunner("ARM64", "fabric-linux-arm64");
const x64PinOnly = linuxRunner("X64", "fabric-linux-x64");
const now = 1_000_000;
const snapshot = (at, ...runners) => JSON.stringify({ at, labels: readyLabels(runners) });
const warm = { wasm: true, arm: true, largePages: true, x64: true };
const routesFor = (...runners) => chooseRunners(snapshot(now, ...runners), true, now, warm);
const hosted = {
  checks: "ubuntu-26.04", helpers: "ubuntu-26.04-arm", fleet: "ubuntu-24.04-arm",
  arm: "ubuntu-24.04-arm", x64: "ubuntu-24.04", kernel: "ubuntu-26.04-arm",
};

test("either idle architecture can route portable work and each pin routes its own jobs", () => {
  const portable = { ...hosted, checks: "fabric-linux", fleet: "fabric-linux", kernel: "fabric-linux" };
  const arm = { helpers: "fabric-linux-arm64", arm: "fabric-linux-arm64" };
  const x64 = { x64: "fabric-linux-x64" };
  assert.deepEqual(readyLabels([armRunner, x64Runner]).sort(), ["fabric-linux", "fabric-linux-arm64", "fabric-linux-x64"]);
  assert.deepEqual(routesFor(armRunner), { ...portable, ...arm });
  assert.deepEqual(routesFor(x64Runner), { ...portable, ...x64 });
  assert.deepEqual(routesFor(armRunner, x64Runner), { ...portable, ...arm, ...x64 });
  assert.deepEqual(routesFor(armRunner, x64Runner, fleetRunner), { ...portable, ...arm, ...x64, fleet: "fabric-fleet" });
  assert.deepEqual(routesFor(fleetRunner), { ...hosted, fleet: "fabric-fleet" });
  assert.deepEqual(routesFor(armPinOnly, x64PinOnly), { ...hosted, ...arm, ...x64 });
  assert.deepEqual(routesFor({ ...armRunner, busy: true }, x64Runner), { ...portable, ...x64 });
  assert.deepEqual(routesFor({ ...armRunner, busy: true }, { ...x64Runner, status: "offline" }), hosted);
});

test("forks and invalid or stale availability use hosted runners", () => {
  const runners = [armRunner, x64Runner, fleetRunner];
  assert.deepEqual(chooseRunners(snapshot(now, ...runners), false, now, warm), hosted);
  const invalid = [undefined, "broken", "null", "{}", snapshot(now - 180_000, ...runners), snapshot(now + 1, ...runners),
    JSON.stringify({ at: now, labels: "fabric-linux" }),
    ...[null, {}, "unknown", "fabric-linux"].map(extra => JSON.stringify({ at: now, labels: ["fabric-linux", extra] }))];
  for (const input of invalid) assert.deepEqual(chooseRunners(input, true, now, warm), hosted);
});

test("cold Docker builds use the required hosted architecture even when both guests are idle", () => {
  const pool = snapshot(now, armRunner, x64Runner);
  const kernel = misses => chooseRunners(pool, true, now, { ...warm, ...misses }).kernel;
  for (const key of Object.keys(warm)) {
    assert.equal(kernel({ [key]: false }), key === "x64" ? "ubuntu-26.04" : "ubuntu-26.04-arm");
  }
  assert.equal(kernel({ arm: false, x64: false }), "ubuntu-26.04-arm");
});

test("the publisher and router follow paginated idle capacity and route forks to hosted jobs", t => {
  const dir = mkdtempSync(join(tmpdir(), "fabric-routing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scripts = new URL("../scripts/fleet-ci/", import.meta.url);
  const cli = (name, args, env) => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL(name, scripts)), ...args], {
      cwd: dir, env: { PATH: dir + ":" + process.env.PATH, ...env }, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
  };
  writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$1" in
  api)
    echo '${JSON.stringify([{ ...armRunner, busy: true }])}'
    case " $* " in
      *" --paginate "*) cat last-page ;;
    esac ;;
  variable)
    test "$2" = set && test "$3" = FABRIC_IDLE_RUNNERS && test "$4" = --env && test "$5" = fabric-ci-routing || exit 1
    while [ "$#" -gt 0 ] && [ "$1" != --body ]; do shift; done
    printf '%s' "$2" > published ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const publish = runner => {
    writeFileSync(join(dir, "last-page"), JSON.stringify([runner]) + "\n");
    cli("availability.mjs", [repository], {});
    return readFileSync(join(dir, "published"), "utf8");
  };
  const published = publish(x64Runner);
  const run = (internal, snapshot = published, ...args) => {
    const output = join(dir, internal + args.join(""));
    rmSync(output, { force: true });
    cli("routing.mjs", args, {
      INTERNAL_PR: internal, FABRIC_RUNNERS: snapshot, GITHUB_OUTPUT: output,
      WASM_READY: "true", ARM_READY: "true", LARGE_PAGES_READY: "true", X64_READY: "true",
    });
    return Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map(line => line.split("=")));
  };
  assert.deepEqual(run("true", published, "--smoke"), { arm: "ubuntu-24.04-arm", x64: "fabric-linux-x64" });
  const hostedSmoke = { arm: "ubuntu-24.04-arm", x64: "ubuntu-24.04" };
  assert.deepEqual(run("false", published, "--smoke"), hostedSmoke);
  const stale = JSON.stringify({ ...JSON.parse(published), at: 0 });
  assert.deepEqual(run("true", stale, "--smoke"), hostedSmoke);
  assert.deepEqual(run("true"), {
    helpers: "ubuntu-26.04-arm", arm: "ubuntu-24.04-arm", fleet: "fabric-linux",
    checks: "fabric-linux", x64: "fabric-linux-x64", kernel: "fabric-linux",
  });
  assert.deepEqual(run("false"), hosted);
  assert.deepEqual(run("true", stale), hosted);
  const lost = publish({ ...x64Runner, busy: true });
  assert.deepEqual(run("true", lost, "--smoke"), hostedSmoke);
  assert.deepEqual(run("true", lost), hosted);
});

test("PR checks keep independent failure results and recheck the smoke labels after the image builds", () => {
  assert.equal(workflow.match(/environment:\n +name: fabric-ci-routing\n +deployment: false/g)?.length, 2);
  assert.equal(workflow.match(/FABRIC_RUNNERS: \$\{\{ vars\.FABRIC_IDLE_RUNNERS \}\}/g)?.length, 2);
  const kernel = workflow.split("\n  kernel:\n")[1].split("\n  smoke:\n")[0];
  assert.match(kernel, /wasm: \$\{\{ steps\.upload\.outcome \}\}/);
  assert.match(kernel, /- id: upload\n +uses: actions\/upload-artifact@[^\n]+\n +with:\n +name: subtree-kernel/);
  const images = [...kernel.matchAll(/- if: \$\{\{ !cancelled\(\) && github\.event_name == 'pull_request' && steps\.sources\.outcome == 'success' \}\}\n +uses: \.\/\.github\/actions\/pr-image\n +with:\n +variant: (\S+)/g)];
  assert.deepEqual(images.map(match => match[1]), ["arm64", "arm64-64k", "x86_64"]);
  assert.ok(kernel.indexOf("node scripts/fleet-ci/routing.mjs --smoke") > images.at(-1).index);
  assert.match(workflow, /smoke:\n    needs: kernel\n[^]*?runs-on: .*needs\.kernel\.outputs\[matrix\.arch\]/);
  assert.match(workflow, /needs\.mac-helper\.outputs\.kernel \|\| 'ubuntu-26\.04-arm'/);
  assert.match(workflow, /needs\.mac-helper\.outputs\.checks \|\| 'ubuntu-26\.04'/);
  assert.match(workflow, /needs\.mac-helper\.outputs\.helpers \|\| 'ubuntu-26\.04-arm'/);
  assert.match(fleet, /needs\.mac-helper\.outputs\.fleet \|\| 'ubuntu-24\.04-arm'/);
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
  assert.equal(args[args.indexOf("--platform") + 1], "linux/arm64");
  const submitFor = platform => spawnSync("bash", [submit, root, "sha256:" + "a".repeat(64), platform], {
    cwd: root, env: { PATH: root + ":" + process.env.PATH }, encoding: "utf8",
  });
  assert.equal(submitFor("amd64").status, 0);
  assert.match(readFileSync(join(root, "args"), "utf8"), /^linux\/amd64$/m);
  assert.equal(submitFor("unsupported").status, 2);
  assert.equal(args[args.indexOf("--requires") + 1], "native,host=linux");
  assert.equal(args[args.indexOf("--image") + 1], "sha256:" + "a".repeat(64));
  assert.equal(args[args.indexOf("--network") + 1], "direct");
  assert.ok(args.includes("--no-project") && args.includes("--stdin"));
  assert.equal(args[args.indexOf("--user") + 1], "0:0");
  assert.deepEqual(args.slice(-2), ["--", "/opt/fabric-ci/start.sh"]);
  assert.doesNotMatch(args.join(" "), /--mount|--workspace|--live|--project\b|--on\b/);
});

test("a lost listener holds its registration across restarts until the guest lifetime has elapsed", t => {
  const root = mkdtempSync(join(tmpdir(), "fabric-hold-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of [".runner", ".credentials", ".credentials_rsaparams"]) writeFileSync(join(root, file), "fixture");
  writeFileSync(join(root, "fabric"), `#!/bin/sh
cat >/dev/null
echo run >> calls
echo "fabric: exit 0 · untrusted guest output" >&2
echo "fabric: $OUTCOME · listener" >&3
exit 1
`, { mode: 0o700 });
  const submit = fileURLToPath(new URL("../scripts/fleet-ci/submit.sh", import.meta.url));
  const run = outcome => spawnSync("bash", [submit, root, "sha256:" + "b".repeat(64)], {
    cwd: root, env: { PATH: root + ":" + process.env.PATH, OUTCOME: outcome }, encoding: "utf8",
  });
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
