import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nativeJobProtocol } from "@fabric/guest/native-job";
import { checkGlibcVersions, isNativeSetupInput } from "../scripts/native-image-check.mjs";
import { chooseRunners, kernelRunner } from "../scripts/fleet-ci/routing.mjs";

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
  assert.match(fleet, /needs\.mac-helper\.outputs\.fleet/);
  const condition = fleet.match(/^    if: >-\n((?:      .*\n)+)/m)?.[1].replace(/\s+/g, " ").trim();
  assert.equal(condition, "${{ !cancelled() && ( (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository) || " +
    "((github.event_name == 'push' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main')) }}");
});

test("Linux CI runs in a fresh guest and macOS stays on hosted runners", () => {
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
  assert.match(workflow, /^  mac-helper:\n    runs-on: macos-\d+$/m);
});

const armLabel = "fabric-jit-arm64";
const x64Label = "fabric-jit-x64";
const snapshot = (at, arm, x64) => JSON.stringify({ at, free: { [armLabel]: arm, [x64Label]: x64 } });
const hosted = { fleet: "ubuntu-24.04-arm", helpers: "ubuntu-26.04-arm", checks: "ubuntu-26.04", warmKernel: "ubuntu-26.04-arm" };

test("each initial PR route consumes one slot from a fresh capacity snapshot", () => {
  const now = 1_000_000;
  const internal = { internal: true };
  for (const input of [undefined, "broken", "null", "{}", snapshot(now - 180_000, 4, 2), snapshot(now + 1, 4, 2),
    snapshot(now, 1, -1), snapshot(now, 1.5, 2), snapshot(now, "1", 2), snapshot(now, null, 2),
    JSON.stringify({ at: now, free: { [armLabel]: 1, unknown: 0 } }),
    JSON.stringify({ at: now, free: { [armLabel]: 1, [x64Label]: 2, unknown: 0 } }),
    JSON.stringify({ at: now, free: { [armLabel]: 1, [x64Label]: 2 }, extra: true })]) {
    assert.deepEqual(chooseRunners(input, internal, now), hosted);
  }
  assert.deepEqual(chooseRunners(snapshot(now, 1, 1), internal, now), { ...hosted, fleet: armLabel, checks: x64Label });
  assert.deepEqual(chooseRunners(snapshot(now, 2, 2), internal, now), {
    fleet: armLabel, helpers: armLabel, checks: x64Label, warmKernel: x64Label,
  });
  assert.deepEqual(chooseRunners(snapshot(now, 3, 2), internal, now), {
    fleet: armLabel, helpers: armLabel, checks: x64Label, warmKernel: armLabel,
  });
  assert.deepEqual(chooseRunners(snapshot(now, 4, 2), {}, now), hosted);
  assert.deepEqual(chooseRunners(snapshot(now, 4, 2), { main: true }, now), { ...hosted, fleet: armLabel });
  assert.deepEqual(chooseRunners(snapshot(now, 0, 2), { main: true }, now), hosted);
});

test("only a Docker build or an unavailable guest needs a hosted kernel job", () => {
  const warm = { wasm: true, arm: true, largePages: true, x64: true };
  for (const [arm, x64, expected] of [[0, 0, "ubuntu-26.04-arm"], [3, 0, armLabel], [0, 2, x64Label], [3, 2, armLabel]]) {
    const routes = chooseRunners(snapshot(1, arm, x64), { internal: true }, 1);
    assert.equal(kernelRunner(routes, warm), expected);
    for (const key of Object.keys(warm)) {
      assert.equal(kernelRunner(routes, { ...warm, [key]: false }), key === "x64" ? "ubuntu-26.04" : "ubuntu-26.04-arm");
    }
    assert.equal(kernelRunner(routes, { ...warm, arm: false, x64: false }), "ubuntu-26.04-arm");
  }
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
  assert.deepEqual(run(internal, fresh), { fleet: hosted.fleet, helpers: hosted.helpers, checks: x64Label, kernel: hosted.warmKernel });
});

test("PR checks keep independent failure results and recheck the smoke labels after the image builds", () => {
  assert.equal(workflow.match(/environment:\n +name: fabric-ci-routing\n +deployment: false/g)?.length, 2);
  assert.equal(workflow.match(/FABRIC_RUNNERS: \$\{\{ vars\.FABRIC_RUNNER_CAPACITY \}\}/g)?.length, 2);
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
  assert.match(workflow, /MAIN_FLEET: .*github\.event_name == 'push' .*github\.event_name == 'workflow_dispatch'.*refs\/heads\/main/);
  assert.match(workflow, /working-directory: scripts\/fleet-ci\/coordinator\n +env:\n +GOTOOLCHAIN: go1\.27\.4\n +run: go test -mod=readonly -race/);
  assert.match(fleet, /needs\.mac-helper\.outputs\.fleet \|\| 'ubuntu-24\.04-arm'/);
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
