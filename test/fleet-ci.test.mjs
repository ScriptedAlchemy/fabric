import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nativeJobProtocol } from "@fabric/guest/native-job";
import { checkGlibcVersions, isNativeSetupInput } from "../scripts/native-image-check.mjs";
import { buildTemplate, parseSlots, prepareJob, retireReason, serveSlots, slotHosts, startService, tools, untilListening } from "../scripts/fleet-ci/mac-runner.mjs";
import { downloadGoModules } from "../scripts/go-download.mjs";
import { lockedPackages, lockOf } from "../scripts/fleet-ci/npm-cache.mjs";
import { baseOf } from "../scripts/fleet-ci/setup-check.mjs";

const workflow = readFileSync(new URL("../.github/workflows/unkernel.yml", import.meta.url), "utf8");
const smoke = workflow.match(/^  smoke:\n((?:    .*\n|\n)*)/m)?.[1] ?? "";
const repository = "owner/fabric";
const base = { GITHUB_REPOSITORY: repository, GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/unkernel.yml@refs/heads/main` };
const pullRequest = head => ({ pull_request: { head: { repo: { full_name: head } } } });

const armLabel = "fabric-live-arm64";
const armRunner = `\${{ vars.ARM64_RUNNER || '${armLabel}' }}`;
const x64Label = "fabric-live-x64";

test("both runner architectures use the same pinned Ubuntu 26.04 base", () => {
  const dockerfile = readFileSync(new URL("../scripts/fleet-ci/Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile.match(/^FROM .+$/gm).at(-1), /^FROM ubuntu:26\.04@sha256:[a-f0-9]{64}$/);
});

test("runner images hold the guest images the locked unkernel package asks for", t => {
  const { version } = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")).packages["node_modules/unkernel"];
  const dockerfile = readFileSync(new URL("../scripts/fleet-ci/Dockerfile", import.meta.url), "utf8");
  assert.equal(dockerfile.match(/^ARG UNKERNEL_VERSION=(.+)$/m)[1], version);
  assert.match(dockerfile, /^RUN node .*unkernel-cache\.mjs /m);

  const directory = mkdtempSync(join(tmpdir(), "fabric-unkernel-cache-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bytes = Buffer.from("guest image"), lock = join(directory, "package-lock.json");
  const check = (locked, image = bytes) => {
    const cache = mkdtempSync(join(directory, "cache-"));
    mkdirSync(join(cache, "v1.0.0"));
    writeFileSync(join(cache, "v1.0.0/distros.json"), JSON.stringify({ distros: [{ name: "alpine", file: "alpine.erofs", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }] }));
    writeFileSync(join(cache, "v1.0.0/alpine.erofs"), image);
    writeFileSync(lock, JSON.stringify({ packages: { "node_modules/unkernel": { version: locked } } }));
    return spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/fleet-ci/unkernel-cache.mjs", import.meta.url)), lock, cache], { encoding: "utf8" });
  };
  assert.equal(check("1.0.0").status, 0);
  assert.match(check("1.0.1").stderr, /bakes the guest images of unkernel v1\.0\.0, but package-lock\.json locks v1\.0\.1/);
  assert.match(check("1.0.0", Buffer.from("other image")).stderr, /alpine\.erofs does not match/);
});

test("the runner setup is one self-contained script with the versions the repository names", () => {
  const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const setup = read("scripts/fleet-ci/setup.sh"), dockerfile = read("scripts/fleet-ci/Dockerfile");
  const version = name => setup.match(new RegExp(`\\b${name}=(\\d\\S+)`))[1];
  assert.equal(baseOf(setup)?.match(/:([\d.]+)-/)[1], tools.find(tool => tool.name === "node").version);
  assert.equal(version("go"), read("native/vz/network/go.mod").match(/^go (\S+)$/m)[1]);
  assert.equal(version("unkernel"), JSON.parse(read("package-lock.json")).packages["node_modules/unkernel"].version);
  assert.equal(version("runner"), dockerfile.match(/^FROM ghcr\.io\/actions\/actions-runner:(\S+)@/m)[1]);
  // Both hold the same packages until the script replaces the image. Debian's ICU is older, and Ubuntu's base has e2fsprogs.
  const packages = text => text.replaceAll("\\\n", " ").match(/[a-z][a-z0-9.+-]+/g);
  const image = [...dockerfile.matchAll(/apt-get install -y --no-install-recommends((?: |\\\n|[a-z0-9.+-])+)/g)].flatMap(match => packages(match[1]));
  const installed = [...setup.matchAll(/packages\+?=\(([^)]+)\)/g)].flatMap(match => packages(match[1].replaceAll("\n", " ")));
  assert.ok(image.includes("buildah") && image.includes("libnss3"));
  assert.deepEqual(installed.sort(), [...image.map(name => name === "libicu78" ? "libicu76" : name), "e2fsprogs"].sort());
  // The launcher runs the file itself, and a layer is keyed by its text, so it may lean on no other file.
  assert.ok(setup.startsWith("#!/bin/bash\n"));
  assert.ok(statSync(new URL("../scripts/fleet-ci/setup.sh", import.meta.url)).mode & 0o100);
  assert.doesNotMatch(setup, /\/fabric\/|\$0|BASH_SOURCE/);
  // curl appears once, inside the function that checks what arrived.
  assert.equal(setup.match(/\bcurl -/g).length, 1);
  const digests = [...setup.matchAll(/^\s*download "[^"]+"(?: \\\n)?\s+(\S+)/gm)].map(match => match[1]);
  assert.equal(digests.length, 4);
  for (const digest of digests) assert.match(digest, /^(?:"\$\w+_sha256"|[0-9a-f]{64})$/);
});

test("a stalled Go download is tried five times with growing pauses, and each directory is fetched once it arrives", async t => {
  t.mock.method(console, "error", () => {});
  const calls = [], pauses = [];
  const pause = async milliseconds => { pauses.push(milliseconds); };
  let stalls = 4;
  await downloadGoModules(["first", "second"], { pause, run(cwd) { calls.push(basename(cwd)); if (stalls-- > 0) return "TLS handshake timeout"; } });
  assert.deepEqual(calls, ["first", "first", "first", "first", "first", "second"]);
  assert.deepEqual(pauses, [2000, 4000, 8000, 16000]);
  calls.length = 0;
  await assert.rejects(downloadGoModules(["first", "second"], { pause, run(cwd) { calls.push(basename(cwd)); return "TLS handshake timeout"; } }),
    /^Error: first: TLS handshake timeout in 5 attempts\.$/);
  assert.equal(calls.length, 5);
});

test("the macOS helper build downloads every module, past a stall, before it compiles", t => {
  const directory = mkdtempSync(join(tmpdir(), "fabric-go-download-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const log = join(directory, "log"), go = join(directory, "go");
  // The first download fails, and so does everything but a download, so the build stops as soon as it compiles.
  writeFileSync(go, `#!/bin/sh\necho "$(basename "$PWD") $*" >> '${log}'\n[ "$1 $2" = "mod download" ] && [ "$(wc -l < '${log}')" -gt 1 ]\n`, { mode: 0o700 });
  const root = fileURLToPath(new URL("..", import.meta.url));
  const build = spawnSync(process.execPath, ["scripts/build-mac-helper.mjs", join(directory, "out")], { cwd: root, encoding: "utf8", env: { ...process.env, GO: go, PATH: `${directory}:${process.env.PATH}` } });
  assert.notEqual(build.status, 0);
  assert.deepEqual(readFileSync(log, "utf8").split("\n").slice(0, 4), ["network", "network", "agent", "bazel"].map(name => `${name} mod download`));
});

test("runner images and Mac jobs carry the same Node, and the exact Go that the modules name", () => {
  const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const dockerfile = read("scripts/fleet-ci/Dockerfile");
  const wanted = read("native/vz/network/go.mod").match(/^go (\S+)$/m)[1];
  assert.equal(read("scripts/fleet-ci/coordinator/go.mod").match(/^go (\S+)$/m)[1], wanted);
  assert.equal(dockerfile.match(/^FROM golang:(\S+)-bookworm@sha256:[0-9a-f]{64} AS go$/m)[1], wanted);
  assert.equal(tools.find(tool => tool.name === "go").version, wanted);
  assert.equal(dockerfile.match(/^FROM node:(\S+)-bookworm-slim@sha256:[0-9a-f]{64} AS node$/m)[1], tools.find(tool => tool.name === "node").version);
  assert.ok(workflow.includes(`GOTOOLCHAIN: go${wanted}\n`));
  for (const { url, version, sha256 } of tools) {
    assert.ok(url.startsWith("https://") && url.includes(version), url);
    assert.match(sha256, /^[0-9a-f]{64}$/);
  }
  assert.match(dockerfile, /^ARG CHROMIUM_FILES_SHA256=[0-9a-f]{64}$/m);
  // CI runs no visible browser, and the job must ask for what the image holds.
  for (const text of [dockerfile, workflow]) assert.deepEqual([...text.matchAll(/playwright install (--.+?);?(?: \\)?$/gm)].map(match => match[1]), ["--only-shell chromium"]);
  // The guest covers ~/.cache with its work disk, which would hide a cache baked there.
  const caches = [...dockerfile.matchAll(/(?:GOMODCACHE|PLAYWRIGHT_BROWSERS_PATH|npm_config_cache|UNKERNEL_CACHE_DIR)=(\/opt\S+)/g)].map(match => match[1]);
  assert.equal(caches.length, 4);
  assert.ok(caches.every(path => path.startsWith("/opt/fabric-ci/")));
});

test("the npm cache holds the locked packages this platform installs", () => {
  const entry = (name, fields = {}) => ({ resolved: `https://registry.npmjs.org/${name}.tgz`, ...fields });
  const lock = { packages: { "": { name: "root" }, "packages/one": { version: "1.0.0" }, "node_modules/one": { resolved: "packages/one", link: true },
    a: entry("a"), again: entry("a"), linux: entry("linux", { os: ["linux"], cpu: ["x64"], libc: ["glibc"] }), arm: entry("arm", { cpu: ["arm64"] }),
    mac: entry("mac", { os: ["darwin"] }), musl: entry("musl", { os: ["linux"], libc: ["musl"] }), windowsless: entry("windowsless", { os: ["!win32"] }), linuxless: entry("linuxless", { os: ["!linux"] }) } };
  assert.deepEqual(lockedPackages(lock, { cpu: "x64" }).map(url => url.split("/").at(-1)), ["a.tgz", "linux.tgz", "windowsless.tgz"]);
  const pinned = { lockfileVersion: 3, packages: { "node_modules/tool": { version: "2.0.0", integrity: "sha512-a", dependencies: { core: "2.0.0" } }, "node_modules/core": { version: "2.0.0", integrity: "sha512-b" }, "node_modules/other": { version: "1.0.0", integrity: "sha512-c" } } };
  assert.deepEqual(Object.keys(lockOf(pinned, "tool").packages), ["", "node_modules/tool", "node_modules/core"]);
  delete pinned.packages["node_modules/core"].integrity;
  assert.throws(() => lockOf(pinned, "tool"), /no digest for core/);
});

test("the Mac installer gives jobs unpacked tools the setup actions find, and only the archives of Go modules", { skip: process.platform === "win32" }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "fabric-mac-fill-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // A stand-in tool whose Go "downloads" one module archive and unpacks it.
  mkdirSync(join(directory, "tool/bin"), { recursive: true });
  writeFileSync(join(directory, "tool/bin/go"), `#!/bin/sh
[ "$*" = "mod download" ] && [ "$GOTOOLCHAIN" = local ] || exit 1
mkdir -p "$GOMODCACHE/cache/download" "$GOMODCACHE/unpacked" && for kind in zip ziphash; do echo "$kind" > "$GOMODCACHE/cache/download/$(basename "$PWD").$kind"; done
`, { mode: 0o755 });
  const archive = execFileSync("tar", ["-czf", "-", "-C", directory, "tool"]);
  const runner = join(directory, "runner"), asked = [];
  await buildTemplate(runner, async (url, sha256) => { asked.push(url); assert.match(sha256, /^[0-9a-f]{64}$/); return archive; });
  assert.match(asked[0], /actions-runner-osx-arm64-/);
  assert.ok(existsSync(join(runner, "tool/bin/go")), "the runner itself keeps its archive's layout");
  assert.deepEqual(asked.slice(1), tools.map(tool => tool.url));
  for (const { name, version } of tools) {
    assert.ok(existsSync(join(runner, "_work/_tool", name, version, "arm64/bin/go")));
    assert.ok(existsSync(join(runner, "_work/_tool", name, version, "arm64.complete")));
  }
  const modules = join(runner, "home/go/pkg/mod");
  assert.deepEqual(globSync("**/*", { cwd: modules }).filter(path => /\./.test(path)).sort(), ["agent", "bazel", "network"].map(name => `cache/download/${name}.zip`));
  assert.equal(existsSync(join(modules, "unpacked")), false);
  // A job's copy already has a home, with the modules in it.
  prepareJob(runner, "fabric-mac");
  assert.equal(globSync("**/*.zip", { cwd: modules }).length, 3);
  for (const path of ["tmp", "hook.mjs", "mac-job-started.sh", "policy"]) assert.ok(existsSync(join(runner, path)), path);
  assert.equal(readFileSync(join(runner, "policy"), "utf8"), "fabric-mac\n");
});

test("every CI job fetches its Go modules with retries before a step can need them", () => {
  const jobs = Object.fromEntries([...workflow.matchAll(/^  ([a-z-]+):\n((?:    .*\n|\n)+)/gm)].map(([, name, body]) => [name, body]));
  const needs = body => ["go test", "go -C", "run: npm test\n", "run: npm run build\n"].map(use => body.indexOf(use)).filter(at => at >= 0);
  const users = Object.entries(jobs).filter(([, body]) => needs(body).length);
  assert.deepEqual(users.map(([name]) => name), ["checks", "smoke", "preview"]);
  for (const [name, body] of users) {
    const download = body.search(/- run: node scripts\/go-download\.mjs .*native\/bazel/);
    assert.ok(download >= 0 && download < Math.min(...needs(body)), name);
  }
  // The coordinator pins a toolchain, which Go also downloads.
  assert.match(jobs.checks, /go-download\.mjs native\/bazel native\/vm-image\/agent native\/vz\/network scripts\/fleet-ci\/coordinator\n +env:\n +GOTOOLCHAIN: go1\.27\.5\n/);
});

test("a pull request keeps its checked guest images in the cache and uploads none", () => {
  const action = readFileSync(new URL("../.github/actions/pr-image/action.yml", import.meta.url), "utf8");
  assert.match(action, /actions\/cache\/save@/);
  assert.doesNotMatch(action, /upload-artifact/);
  assert.match(workflow.split("\n  image:\n")[1], /- if: github\.event_name != 'pull_request'\n +uses: actions\/upload-artifact@.*\n +with:\n +name: native-image-/);
});

test("an image build in CI takes the agent's Go modules from the runner and retries a missing one before it starts", () => {
  // Catches a build that fails because the module proxy did not answer once.
  const action = readFileSync(new URL("../.github/actions/pr-image/action.yml", import.meta.url), "utf8");
  assert.match(action, /node scripts\/go-download\.mjs native\/vm-image\/agent\n +export NATIVE_VM_GO_MODULES="\$\(go env GOMODCACHE\)\/cache\/download"\n.*scripts\/build-native-vm-image\.sh/);
  const recipe = readFileSync(new URL("../native/vm-image/Dockerfile", import.meta.url), "utf8");
  assert.match(recipe, /^RUN --mount=type=bind,from=modules,target=\/modules \\\n +export GOPROXY=file:\/\/\/modules,https:/m);
});

test("CI rebuilds a guest image, and its kernel, only for files that can change them", t => {
  // Catches an agent edit that compiles three kernels, and a kernel kept although its build arguments or patch names changed.
  const checkout = fileURLToPath(new URL("../", import.meta.url));
  const action = readFileSync(join(checkout, ".github/actions/pr-image/action.yml"), "utf8");
  for (const part of ["image", "kernel"]) assert.ok(action.includes(`key: native-${part}-\${{ inputs.variant }}-\${{ steps.inputs.outputs.${part} }}\n`), part);
  assert.doesNotMatch(workflow, /key: native-/, "pull requests and main share the action's keys");
  const script = action.match(/- id: inputs\n +shell: bash\n +run: \|\n((?: {8}.*\n)+)/)[1];

  const cwd = mkdtempSync(join(tmpdir(), "fabric-image-key-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const recipe = globSync("native/vm-image/**/*", { cwd: checkout }).filter(file => statSync(join(checkout, file)).isFile());
  const builder = "scripts/build-native-vm-image.sh";
  for (const file of [...recipe, builder]) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), readFileSync(join(checkout, file)));
  }
  execFileSync("git", ["init", "--quiet", "--template="], { cwd, env });
  const keys = () => {
    execFileSync("git", ["add", "--all"], { cwd, env });
    const output = join(cwd, ".git/outputs");
    writeFileSync(output, "");
    execFileSync("bash", ["-eo", "pipefail", "-c", script], { cwd, env: { ...env, GITHUB_OUTPUT: output } });
    return Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map(line => line.split("=")));
  };
  const before = keys();
  const changed = () => Object.entries(keys()).filter(([part, key]) => key !== before[part]).map(([part]) => part);

  // The kernel build sees exactly the files its recipe copies, and the script that starts it.
  const copied = new Set([...readFileSync(join(checkout, "native/vm-image/kernel.Dockerfile"), "utf8").matchAll(/^COPY (?!--from)(.+) \S+$/gm)]
    .flatMap(match => match[1].split(" ")).flatMap(path => recipe.filter(file => file.startsWith(`native/vm-image/${path}`))));
  assert.ok(copied.has("native/vm-image/build-kernel.sh"));
  for (const file of [...recipe, builder]) {
    const contents = readFileSync(join(cwd, file));
    writeFileSync(join(cwd, file), contents + "\n# edited\n");
    const expected = copied.has(file) ? ["image", "kernel"] : isNativeSetupInput(file) && !file.endsWith("/LGPL-2.1.txt") ? ["image"] : [];
    assert.deepEqual(changed(), expected, file);
    writeFileSync(join(cwd, file), contents);
  }
  assert.deepEqual(changed(), []);
  const patch = join(cwd, recipe.find(file => file.endsWith(".patch")));
  renameSync(patch, patch.replace(/\.patch$/, "-renamed.patch"));
  assert.deepEqual(changed(), ["image", "kernel"], "a renamed patch");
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
  const handoff = { GITHUB_WORKFLOW_REF: repository + "/.github/workflows/disk-handoff.yml@refs/heads/main" };
  run("workflow_dispatch", {}, { ...main, ...handoff });
  run("workflow_dispatch", {}, { ...handoff, GITHUB_REF: "refs/heads/topic" }, /only on main/);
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

test("the Mac runner hook admits only the helper job of main and same-repository pull requests", t => {
  const run = runnerHook(t, "fabric-mac-main");
  const helper = { GITHUB_JOB: "mac-helper" };
  run("pull_request", pullRequest(repository), helper);
  run("pull_request", pullRequest("fork/fabric"), helper, /never reach the fleet/);
  run("pull_request", pullRequest(repository), { GITHUB_JOB: "route" }, /only the mac-helper job/);
  for (const name of ["push", "workflow_dispatch"]) {
    run(name, {}, { ...helper, GITHUB_REF: "refs/heads/main" });
    run(name, {}, { ...helper, GITHUB_REF: "refs/heads/topic" }, /only on main/);
  }
  run("pull_request", pullRequest(repository), { ...helper, GITHUB_WORKFLOW_REF: repository + "/.github/workflows/other.yml@refs/heads/main" },
    /not this repository's unkernel.yml/);
});

test("another Mac's hook admits pull requests and never main", t => {
  const run = runnerHook(t, "fabric-mac");
  const helper = { GITHUB_JOB: "mac-helper" };
  run("pull_request", pullRequest(repository), helper);
  run("pull_request", pullRequest("fork/fabric"), helper, /never reach the fleet/);
  for (const name of ["push", "workflow_dispatch"]) run(name, {}, { ...helper, GITHUB_REF: "refs/heads/main" }, /only pull requests/);
});

test("every job names a Fabric runner, ARM64 yields to a chosen GitHub runner, and a fork starts none", () => {
  const jobs = Object.fromEntries(workflow.split("\njobs:\n")[1].split(/\n(?=  [a-z-]+:\n)/).map(job => [job.match(/^ *([a-z-]+):\n/m)[1], job]));
  const field = (job, name) => jobs[job].match(new RegExp(`^    ${name}: (.+)$`, "m"))?.[1];
  assert.deepEqual(Object.fromEntries(Object.keys(jobs).map(job => [job, field(job, "runs-on")])), {
    checks: x64Label, "linux-helpers": armRunner, "mac-helper": "${{ github.event_name == 'pull_request' && 'fabric-macos-arm64' || 'fabric-macos-arm64-main' }}",
    kernel: x64Label, "kernel-build": armRunner,
    smoke: `\${{ matrix.arch == 'x64' && '${x64Label}' || vars.ARM64_RUNNER || '${armLabel}' }}`,
    image: "${{ matrix.runner }}",
    preview: x64Label,
  });
  const trusted = "${{ github.event.pull_request.head.repo.full_name == github.repository || github.ref == 'refs/heads/main' }}";
  for (const job of ["checks", "kernel", "image", "linux-helpers", "mac-helper"]) assert.equal(field(job, "if"), trusted, job);
  // An image builds on its own architecture. Nothing here emulates another.
  assert.deepEqual([...jobs.image.matchAll(/- variant: (\S+)\n(?: +also: (\S+)\n)? +runner: (.+)/g)].map(match => match.slice(1)),
    [["arm64", "arm64-64k", armRunner], ["x86_64", undefined, x64Label]]);
  assert.match(jobs.image, /- if: matrix\.also\n +uses: \.\/\.github\/actions\/pr-image\n +with:\n +variant: \$\{\{ matrix\.also \}\}\n/);
  // Every job that can leave Fabric's runners installs what their image holds, at the versions it holds.
  for (const [job, text] of Object.entries(jobs)) assert.equal(text.includes("uses: ./.github/actions/hosted-tools\n"), text.includes("ARM64_RUNNER"), job);
  const tools = readFileSync(new URL("../.github/actions/hosted-tools/action.yml", import.meta.url), "utf8");
  const image = readFileSync(new URL("../scripts/fleet-ci/Dockerfile", import.meta.url), "utf8");
  assert.equal(/node-version: (.+)/.exec(tools)[1], /FROM node:([\d.]+)-/.exec(image)[1]);
  assert.equal(/go-version: (.+)/.exec(tools)[1], /FROM golang:([\d.]+)-/.exec(image)[1]);
  assert.equal(tools.match(/^    - /gm).length, tools.match(/^    - if: runner\.environment == 'github-hosted'(?: && .+)?$/gm).length);
  const handoff = readFileSync(new URL("../.github/workflows/disk-handoff.yml", import.meta.url), "utf8");
  assert.deepEqual([...handoff.matchAll(/^    runs-on: (.+)$/gm)].map(match => match[1]), [x64Label, armLabel]);
  // These run only after one of the jobs above, or on main.
  assert.equal(field("kernel-build", "needs"), "kernel");
  assert.equal(field("kernel-build", "if"), "needs.kernel.outputs.wasm == 'skipped'");
  assert.equal(field("smoke", "needs"), "[kernel, kernel-build]");
  // Without a status check GitHub adds success(), and a skipped kernel-build would skip the preview.
  assert.match(field("preview", "if"), /^\$\{\{ !cancelled\(\) && !failure\(\) && github\.ref == 'refs\/heads\/main' && \(/);
});

test("Mac CI jobs that run at once cannot read, signal or inspect each other or their owner, or write outside their directories", {
  skip: process.platform !== "darwin" && "needs macOS",
}, async t => {
  const jobs = mkdtempSync("/Users/Shared/fabric-mac-jobs-");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "fabric-mac-home-")));
  t.after(() => { for (const path of [jobs, home]) rmSync(path, { recursive: true, force: true }); });
  const [mine, other] = ["mine", "other"].map(name => join(jobs, name));
  for (const directory of [mine, other]) mkdirSync(directory);
  for (const directory of [home, other]) writeFileSync(join(directory, "secret"), "private");
  const probe = join(mine, "environment");
  execFileSync("cc", ["-o", probe, fileURLToPath(new URL("./fixtures/process-environment.c", import.meta.url))]);
  const profile = fileURLToPath(new URL("../scripts/fleet-ci/mac-runner.sb", import.meta.url));
  const sandbox = root => ["-D", `HOME=${home}`, "-D", `JOBS=${jobs}`, "-D", `ROOT=${root}`, "-f", profile];
  const run = script => spawnSync("sandbox-exec", [...sandbox(mine), "/bin/sh", "-c", script], { cwd: mine, encoding: "utf8" });
  // A second job under the same profile, and a process of the owner's.
  const marker = `waiting-${randomUUID()}`, registration = `private-${randomUUID()}`;
  const wait = [process.execPath, "-e", "console.log('up'); setInterval(() => {}, 1000)", marker];
  // As in a real job, nothing of the caller's environment passes through. NODE_OPTIONS can name a preload the sandbox closes.
  const env = { PATH: "/usr/bin:/bin", REGISTRATION: registration };
  const running = [spawn("sandbox-exec", [...sandbox(other), ...wait], { cwd: other, env }), spawn(wait[0], wait.slice(1), { env })];
  t.after(() => { for (const child of running) child.kill("SIGKILL"); });
  for (const child of running) {
    await Promise.race([once(child.stdout, "data"), once(child, "exit").then(([code]) => assert.fail(`the waiting process exited with ${code}`))]);
  }
  // The probe itself works on a process the caller may inspect.
  for (const child of running) {
    assert.equal(execFileSync(probe, [String(child.pid), registration], { encoding: "utf8" }), "KERN_PROCARGS environment\nKERN_PROCARGS2 environment\nKERN_PROC\n");
  }
  assert.equal(spawnSync("pgrep", ["-f", marker]).status, 0);

  const allowed = run("echo built > result && cat result && sleep 5 & kill -0 $! && wait $!; ls");
  assert.match(allowed.stdout, /^built$/m, allowed.stderr);
  for (const script of [`cat '${home}/secret'`, `ls '${home}'`, `echo x > '${home}/new'`, "ls /private/tmp", "ls /Volumes",
    `cat '${other}/secret'`, `ls '${other}'`, `echo x > '${other}/new'`, `ln '${other}/secret' linked && cat linked`,
    `cp -c '${other}/secret' cloned && cat cloned`, `mv '${other}/secret' moved`,
    ...[process.pid, ...running.map(child => child.pid)].flatMap(pid => [`kill -0 ${pid}`, `./environment ${pid} ${registration}`]),
    `pgrep -f ${marker.slice(0, 20)}'${marker.slice(20)}'`]) {
    const refused = run(script);
    assert.notEqual(refused.status, 0, script);
    assert.equal(refused.stdout, "", script);
  }
});

test("a Mac install outlasts the old service's shutdown, and reports a service that never starts", async () => {
  let attempts = 0, waited = 0;
  const pause = async milliseconds => { waited += milliseconds; };
  await startService(() => { if (++attempts <= 31) throw new Error("Bootstrap failed: 5"); }, pause);
  assert.equal(waited, 31_000);
  await assert.rejects(startService(() => { throw new Error("Bootstrap failed: 5"); }, pause), /Bootstrap failed/);
});

test("a Mac runner counts as working only once it listens for jobs", async t => {
  const start = script => {
    const child = spawn("sh", ["-c", script]);
    t.after(() => child.kill("SIGKILL"));
    return child;
  };
  await untilListening(start("echo Connected; echo 'now: Listening for Jobs'; exec sleep 60"), 60_000);
  await assert.rejects(untilListening(start("echo 'Runner connect error: no domain'; exec sleep 60"), 1000), /waited 1 s before it listened.*\nRunner connect error: no domain/s);
  await assert.rejects(untilListening(start("echo refused >&2; exit 3"), 60_000), /exited before it listened.*\nrefused/s);
});

test("a stuck Mac job and a failing one leave the other slots serving", async t => {
  t.mock.method(console, "error", () => {});
  const stop = new AbortController();
  const stuck = Promise.withResolvers();
  let started = 0, served = 0;
  await serveSlots(3, async () => {
    const job = started++;
    if (job === 0) return stuck.promise;
    if (job === 1) throw new Error("registration failed");
    if (++served === 5) { stop.abort(); stuck.resolve(); }
  }, stop.signal, 1);
  assert.ok(served >= 5);
});

test("Linux CI runs in a fresh guest and no Linux job waits for the macOS helper", () => {
  assert.match(smoke, /test -x \/opt\/fabric-ci\/listen\.sh/);
  const listener = readFileSync(new URL("../scripts/fleet-ci/listen.sh", import.meta.url), "utf8");
  const hook = readFileSync(new URL("../scripts/fleet-ci/job-started.sh", import.meta.url), "utf8");
  assert.match(listener, /^tar -xf - \.runner \.credentials \.credentials_rsaparams$/m);
  assert.match(listener, /^  sleep 5m$/m);
  assert.doesNotMatch(listener, /JITCONFIG/);
  assert.match(listener, /^exec bin\/Runner\.Listener run --once$/m);
  assert.match(hook, /^rm -f \.credentials \.credentials_rsaparams$/m);
  assert.match(smoke, /NoNewPrivs/);
  assert.match(smoke, /findmnt .*GITHUB_WORKSPACE/);
  assert.match(smoke, /persist-credentials: false/);
  assert.match(smoke, /run: npm test/);
  assert.match(smoke, /if: matrix\.arch == 'arm'\n +run: \|\n +go -C native\/span test -race \.\/\.\.\.\n +go -C native\/bazel test -race \.\/\.\.\.\n/);
  assert.doesNotMatch(smoke, /--workspace|fabric on|--live|sudo|ssh /);
  assert.deepEqual([...workflow.matchAll(/^    needs: .*mac-helper.*$/gm)].map(match => match[0].trim()),
    ["needs: [kernel, kernel-build, mac-helper, linux-helpers, image]"]);
});

test("Linux checks report the architecture and verify runner isolation before checkout", () => {
  const checks = workflow.match(/^  checks:\n((?:    .*\n|\n)*)/m)?.[1] ?? "";
  const beforeCheckout = checks.split("uses: actions/checkout@")[0];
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

test("a job that can run on a Fabric runner stops within the 35-minute job limit there", () => {
  const jobs = workflow.split("\njobs:\n")[1].split(/\n  (?=[a-z-]+:\n)/).map(job => job.replace(/^ +/, ""));
  for (const job of jobs) {
    const timeout = job.match(/\n    timeout-minutes: (.+)/)?.[1];
    assert.ok(Number(timeout) >= 1 && Number(timeout) <= 35, job.split(":")[0] + " has timeout " + timeout);
  }
});

test("the runner reaches QEMU's DNS forwarder only behind QEMU", () => {
  const start = readFileSync(new URL("../scripts/fleet-ci/start.sh", import.meta.url), "utf8");
  const line = start.split("\n").find(line => line.includes("10.0.2.3/32"));
  const routes = route => spawnSync("bash", ["-c", `ip() { if [[ $* == "-4 route show default" ]]; then echo "${route}"; else echo "ran ip $*"; fi; }\nset -euo pipefail\n${line}`],
    { encoding: "utf8" });
  assert.equal(routes("default via 10.0.2.2 dev eth0 ").stdout, "ran ip route add 10.0.2.3/32 dev eth0\n");
  const mac = routes("default via 192.0.2.1 dev eth0 ");
  assert.deepEqual([mac.status, mac.stdout, mac.stderr], [0, "", ""]);
});

test("the demo smokes keep their Fabric home on the runner's work disk", () => {
  const start = readFileSync(new URL("../scripts/fleet-ci/start.sh", import.meta.url), "utf8");
  assert.match(start, /\n    mount --bind \/mnt\/jobs \/home\/runner\/_work\n/);
  const smoke = workflow.split("\n  smoke:\n")[1].split("\n  mac-helper:\n")[0];
  assert.match(smoke, /\n      - if: matrix\.arch == 'x64'\n        env:\n          FABRIC_HOME: \$\{\{ runner\.temp \}\}\/fabric-home\n        run: npm run test:demos\n/);
});

test("PR checks keep independent failure results", () => {
  const kernel = workflow.split("\n  kernel:\n")[1].split("\n  kernel-build:\n")[0];
  assert.match(kernel, /wasm: \$\{\{ steps\.upload\.outcome \}\}/);
  assert.match(kernel, /- id: upload\n +if: steps\.sources\.outputs\.seed == 'true' \|\| steps\.kernel-cache\.outputs\.cache-hit == 'true'\n +uses: actions\/upload-artifact@[^\n]+\n +with:\n +name: subtree-kernel/);
  // A build that saved under another key than the lookup's would run again for every pull request.
  assert.match(kernel, /key: kernel-pair-arm64-\$\{\{ steps\.sources\.outputs\.digest \}\}\n/);
  assert.match(kernel, /digest: \$\{\{ steps\.sources\.outputs\.digest \}\}\n/);
  assert.match(workflow.split("\n  kernel-build:\n")[1].split("\n  smoke:\n")[0],
    /build-kernel\.sh\n[\s\S]*key: kernel-pair-arm64-\$\{\{ needs\.kernel\.outputs\.digest \}\}\n[\s\S]*name: subtree-kernel\n/);
  assert.match(workflow.split("\n  image:\n")[1], /^    if: .+\n    strategy:\n      fail-fast: false\n/);
  assert.match(workflow, /smoke:\n    needs: \[kernel, kernel-build\]\n/);
  assert.match(workflow, /working-directory: scripts\/fleet-ci\/coordinator\n +env:\n +GOTOOLCHAIN: go1\.27\.5\n +run: go test -mod=readonly -race/);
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

test("install's counts name the Mac that serves each slot", () => {
  assert.deepEqual(slotHosts(parseSlots(["1", "other-mac=2"])), [undefined, "other-mac", "other-mac"]);
  assert.deepEqual(slotHosts(parseSlots(["1", "a=1", "b.local=0"])), [undefined, "a"]);
  assert.throws(() => parseSlots(["0", "a=1"]), /at least one job on this Mac/);
  for (const counts of [["x"], ["10"], ["1", "other-mac"], ["1", "-oProxyCommand=1"], ["1", "a b=1"]]) assert.throws(() => parseSlots(counts), /Expected a number|not an SSH host name/);
});

test("a runner on another Mac retires when idle without its service or on battery, and never during a job", () => {
  const ac = "Now drawing from 'AC Power'", battery = "Now drawing from 'Battery Power'";
  assert.equal(retireReason({ busy: false, silentMs: 15_000, power: ac }), undefined);
  assert.match(retireReason({ busy: false, silentMs: Infinity, power: ac }), /out of reach/);
  assert.match(retireReason({ busy: false, silentMs: 0, power: battery }), /battery/);
  assert.match(retireReason({ busy: false, silentMs: 0, power: "" }), /battery/);
  assert.equal(retireReason({ busy: true, silentMs: Infinity, power: battery }), undefined);
});
