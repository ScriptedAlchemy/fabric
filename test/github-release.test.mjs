import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildConfiguration } from "../scripts/federation-inputs.mjs";
import {
  assertKernelsMatch,
  assertPreflightJob,
  assertRcBuildInputs,
  assertReleaseAssets,
  assertReleaseStillExact,
  assertReleaseWorkflow,
  checkoutDirty,
  checkoutHead,
  createPrerelease,
  kernelDigests,
  publishPrerelease,
  releaseBuild,
  verifyPreflight,
} from "../scripts/github-release.mjs";
import { published } from "../scripts/package-scope.mjs";

const sha = "06b60481746ccf9f05dcfa4d9d5dacc4704c899d";
const stamp = "20261215T012345Z";
const rcVersion = `0.0.0-rc.${stamp}.g${sha.slice(0, 12)}`;
const experimentalVersion = `0.0.0-experimental.${stamp}.g${sha.slice(0, 12)}`;

test("GitHub publication requires an OIDC-enabled dispatch at the selected main commit", () => {
  const env = {
    GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: sha, GITHUB_REPOSITORY: "ScriptedAlchemy/unkernel-runner-lab", RUNNER_TEMP: "/tmp",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture",
  };
  assert.doesNotThrow(() => assertReleaseWorkflow(sha, env));
  for (const field of Object.keys(env)) {
    assert.throws(() => assertReleaseWorkflow(sha, { ...env, [field]: "" }), /GitHub Actions OIDC/, field);
  }
  assert.throws(() => assertReleaseWorkflow("a".repeat(40), env), /GitHub Actions OIDC/);
});

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "fabric-github-release-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeChecksummedAssets(directory, version, { badChecksum = false, missing = false, extra = false } = {}) {
  mkdirSync(directory, { recursive: true });
  const files = [...published.map(name => `fabric-${name}-${version}.tgz`), "install.sh"];
  for (const name of files) writeFileSync(join(directory, name), `${name}\n`);
  if (extra) writeFileSync(join(directory, `fabric-extra-${version}.tgz`), "extra\n");
  if (missing) rmSync(join(directory, files[0]));
  const lines = files.map(name => {
    const path = join(directory, name);
    if (!existsSafe(path)) return "";
    const hash = badChecksum && name === files[0] ? "0".repeat(64) : hashFile(path);
    return `${hash}  ${name}`;
  }).filter(Boolean);
  writeFileSync(join(directory, "SHA256SUMS"), lines.join("\n") + "\n");
}

function existsSafe(path) {
  try { readFileSync(path); return true; } catch { return false; }
}

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function git(directory, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  return execFileSync("git", ["-C", directory, ...args], { cwd: directory, env, encoding: "utf8" }).trim();
}

function withoutBuildEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !name.startsWith("UNKERNEL_") && !name.startsWith("PUBLIC_") && name !== "NODE_ENV"));
}

test("RC and experimental versions keep distinct deterministic release identities", () => {
  const rc = releaseBuild({ mode: "rc", sha, timestamp: stamp, dirty: false, env: {} });
  assert.equal(rc.version, rcVersion);
  assert.equal(rc.tag, `fabric-${rcVersion}`);
  assert.equal(rc.mode, "rc");
  assert.equal(rc.dirty, false);

  const experimental = releaseBuild({ mode: "experimental", sha, timestamp: stamp, dirty: true, notes: "local", env: {} });
  assert.equal(experimental.version, experimentalVersion);
  assert.equal(experimental.tag, `fabric-${experimentalVersion}`);
  assert.equal(experimental.mode, "experimental");
  assert.equal(experimental.notes, "local");
});

test("dirty RC is refused before publication even with notes", () => {
  assert.throws(
    () => releaseBuild({ mode: "rc", sha, timestamp: stamp, dirty: true, notes: "not allowed", env: {} }),
    /clean checkout/,
  );
  const calls = [];
  const run = (...args) => calls.push(args);
  const build = releaseBuild({ mode: "experimental", sha, timestamp: stamp, dirty: true, notes: "local changes", env: {} });
  assert.throws(() => createPrerelease(run, { ...build, mode: "rc", dirty: true, notes: "not allowed" }, [], "a".repeat(64)), /clean checkout/);
  assert.deepEqual(calls, []);
});

test("RC refuses inherited build-input overrides while experimental builds retain them", () => {
  const overrides = {
    UNKERNEL_BUILD_DIR: "other-dist",
    UNKERNEL_KERNEL_FILE: "build/unkernel-cpu-online.wasm",
    UNKERNEL_STATE_FILE: "state.uks",
    UNKERNEL_STARTUP_FILE: "startup.mjs",
    UNKERNEL_REMOTE_NAME: "other_remote",
    PUBLIC_BUILD_VALUE: "changed",
    NODE_ENV: "development",
  };
  for (const [name, value] of Object.entries(overrides)) {
    assert.throws(
      () => releaseBuild({ mode: "rc", sha, timestamp: stamp, dirty: false, env: { [name]: value } }),
      new RegExp(name),
    );
  }
  assert.throws(
    () => releaseBuild({ mode: "rc", sha, timestamp: stamp, dirty: false, env: overrides }),
    /PUBLIC_BUILD_VALUE.*UNKERNEL_BUILD_DIR/,
  );
  assert.doesNotThrow(() => releaseBuild({ mode: "rc", sha, timestamp: stamp, dirty: false, env: { NODE_ENV: "production" } }));
  assert.doesNotThrow(() => releaseBuild({ mode: "experimental", sha, timestamp: stamp, dirty: false, env: overrides }));
  assert.doesNotThrow(() => assertRcBuildInputs({ PATH: "/usr/bin" }));
});

test("RC identity is rechecked after the build and a dirty tree fails", () => {
  const build = releaseBuild({ mode: "rc", sha, timestamp: stamp, dirty: false, env: {} });
  assert.doesNotThrow(() => assertReleaseStillExact(build, sha, false));
  assert.throws(() => assertReleaseStillExact(build, sha, true), /became dirty/);
  assert.throws(() => assertReleaseStillExact(build, sha + "0", false), /commit changed/);
});

test("experimental dirty builds retain the notes gate and old identity", () => {
  assert.throws(
    () => createPrerelease(() => { throw new Error("must not call gh"); }, releaseBuild({
      mode: "experimental", sha, timestamp: stamp, dirty: true, env: {},
    }), [], "a".repeat(64)),
    /--notes/,
  );
  const build = releaseBuild({ mode: "experimental", sha, timestamp: stamp, dirty: true, notes: "changes", env: {} });
  assert.equal(build.version, experimentalVersion);
  assert.doesNotThrow(() => assertReleaseStillExact(build, sha, true));
  assert.throws(() => assertReleaseStillExact(build, sha, false), /changed during verification/);
});

test("RC release metadata is private, targeted, prerelease and clearly titled", () => {
  const build = releaseBuild({ mode: "rc", sha, timestamp: stamp, dirty: false, env: {} });
  const calls = [];
  const run = (...args) => {
    if (args[0] === "repo") return "PRIVATE";
    if (args[0] === "api") return sha;
    calls.push(args);
    return "https://example.invalid/release";
  };
  const assets = published.map(name => `fabric-${name}-${rcVersion}.tgz`);
  const kernels = {
    "unkernel.wasm": "b".repeat(64),
    "unkernel-memory64.wasm": "c".repeat(64),
    "unkernel-cpu-online.wasm": "d".repeat(64),
  };
  const url = createPrerelease(run, build, assets, kernels);
  assert.equal(url, "https://example.invalid/release");
  assert.equal(calls.length, 1);
  const args = calls[0];
  assert.deepEqual(args.slice(0, 6), ["release", "create", build.tag, ...assets.slice(0, 3)]);
  assert.equal(args[args.indexOf("--repo") + 1], "ScriptedAlchemy/unkernel-runner-lab");
  assert.equal(args[args.indexOf("--target") + 1], sha);
  assert.ok(args.includes("--prerelease") && args.includes("--latest=false"));
  assert.equal(args[args.indexOf("--title") + 1], `Fabric RC · ${stamp}`);
  const notes = args[args.indexOf("--notes") + 1];
  assert.match(notes, /Release candidate/);
  assert.match(notes, new RegExp(rcVersion));
  assert.match(notes, /b{64}/);
  assert.match(notes, /unkernel-memory64\.wasm/);
  assert.match(notes, /c{64}/);
  assert.match(notes, /unkernel-cpu-online\.wasm/);
  assert.match(notes, /d{64}/);
  assert.doesNotMatch(notes, /uncommitted changes/);
});

test("experimental release notes include every selected kernel digest", () => {
  const build = releaseBuild({ mode: "experimental", sha, timestamp: stamp, dirty: false, env: {} });
  const calls = [];
  const run = (...args) => {
    if (args[0] === "repo") return "PRIVATE";
    if (args[0] === "api") return sha;
    calls.push(args);
    return "https://example.invalid/release";
  };
  const kernels = {
    "unkernel.wasm": "e".repeat(64),
    "unkernel-memory64.wasm": "f".repeat(64),
    "unkernel-smp.wasm.gz": "a".repeat(64),
  };
  createPrerelease(run, build, [], kernels);
  const args = calls[0];
  const notes = args[args.indexOf("--notes") + 1];
  assert.match(notes, /Experimental local build/);
  assert.match(notes, /e{64}/);
  assert.match(notes, /unkernel-memory64\.wasm/);
  assert.match(notes, /f{64}/);
  assert.match(notes, /unkernel-smp\.wasm\.gz/);
  assert.match(notes, /a{64}/);
});

test("release assets require exactly eight same-version tarballs and matching checksums", t => {
  const directory = fixture(t);
  const good = join(directory, "good");
  writeChecksummedAssets(good, rcVersion);
  assert.doesNotThrow(() => assertReleaseAssets(good, rcVersion));
  const sums = join(good, "SHA256SUMS");
  const list = readFileSync(sums, "utf8");
  writeFileSync(sums, list + list.split("\n")[0] + "\n");
  assert.throws(() => assertReleaseAssets(good, rcVersion), /SHA256SUMS|Checksum/);

  const badChecksum = join(directory, "bad-checksum");
  writeChecksummedAssets(badChecksum, rcVersion, { badChecksum: true });
  assert.throws(() => assertReleaseAssets(badChecksum, rcVersion), /Checksum verification failed/);

  const missing = join(directory, "missing");
  writeChecksummedAssets(missing, rcVersion, { missing: true });
  assert.throws(() => assertReleaseAssets(missing, rcVersion), /Expected exactly eight/);

  const extra = join(directory, "extra");
  writeChecksummedAssets(extra, rcVersion, { extra: true });
  assert.throws(() => assertReleaseAssets(extra, rcVersion), /Expected exactly eight/);

  const wrongVersion = join(directory, "wrong-version");
  writeChecksummedAssets(wrongVersion, rcVersion);
  assert.throws(() => assertReleaseAssets(wrongVersion, experimentalVersion), /Expected exactly eight/);
});

test("installed kernels must match the build-selected kernel and the source build loop separately", t => {
  const directory = fixture(t);
  const source = join(directory, "source-node");
  const installed = join(directory, "installed-node");
  mkdirSync(source);
  mkdirSync(installed);
  writeFileSync(join(source, "unkernel.wasm"), "pack-copy");
  writeFileSync(join(installed, "unkernel.wasm"), "pack-copy");
  const selected = join(directory, "custom-kernel.wasm");
  writeFileSync(selected, "build-selected");

  assert.throws(() => assertKernelsMatch(source, installed, selected), error => {
    assert.match(error.message, /selected source artifact/);
    assert.match(error.message, /build-selected kernel/);
    return true;
  });

  writeFileSync(join(installed, "unkernel.wasm"), "build-selected");
  assert.throws(() => assertKernelsMatch(source, installed, selected), error => {
    assert.match(error.message, /source build artifact/);
    assert.doesNotMatch(error.message, /build-selected kernel/);
    return true;
  });

  writeFileSync(join(source, "unkernel.wasm"), "build-selected");
  assert.doesNotThrow(() => assertKernelsMatch(source, installed, selected));
  assert.deepEqual(kernelDigests(installed), { "unkernel.wasm": hashFile(join(installed, "unkernel.wasm")) });
  assert.throws(
    () => assertKernelsMatch(source, installed, join(directory, "missing.wasm")),
    /build-selected kernel/,
  );
});

test("multi-hyphen kernel names are tracked and extra installed kernels are rejected", t => {
  const directory = fixture(t);
  const source = join(directory, "source-node");
  const installed = join(directory, "installed-node");
  mkdirSync(source);
  mkdirSync(installed);
  const names = ["unkernel.wasm", "unkernel-memory64.wasm", "unkernel-smp.wasm.gz", "unkernel-cpu-online.wasm"];
  for (const name of names) {
    writeFileSync(join(source, name), name);
    writeFileSync(join(installed, name), name);
  }
  assert.doesNotThrow(() => assertKernelsMatch(source, installed));
  assert.deepEqual(Object.keys(kernelDigests(installed)), [...names].sort());

  writeFileSync(join(installed, "unkernel-cpu-online-extra.wasm"), "extra");
  assert.throws(() => assertKernelsMatch(source, installed), error => {
    assert.match(error.message, /do not match source artifacts/);
    assert.match(error.message, /unkernel-cpu-online-extra\.wasm/);
    return true;
  });
  rmSync(join(installed, "unkernel-cpu-online-extra.wasm"));

  rmSync(join(installed, "unkernel-cpu-online.wasm"));
  assert.throws(() => assertKernelsMatch(source, installed), /do not match source artifacts/);
});

test(".env-selected kernel resolution follows build precedence and feeds verification and RC refusal", async t => {
  const directory = fixture(t);
  writeFileSync(join(directory, ".env"), "UNKERNEL_KERNEL_FILE=build/from-env.wasm\nUNKERNEL_BUILD_DIR=from-env-out\n");
  writeFileSync(join(directory, ".env.production.local"), "UNKERNEL_KERNEL_FILE=build/unkernel-cpu-online.wasm\n");
  t.mock.property(process, "env", { ...withoutBuildEnv(), NODE_ENV: "production" });

  const configuration = await buildConfiguration(directory);
  assert.equal(configuration.kernelFile, join(directory, "build/unkernel-cpu-online.wasm"));
  assert.equal(configuration.directory, join(directory, "from-env-out"));
  assert.equal(configuration.env.UNKERNEL_KERNEL_FILE, "build/unkernel-cpu-online.wasm");

  mkdirSync(join(directory, "build"), { recursive: true });
  writeFileSync(configuration.kernelFile, "env-selected");
  const source = join(directory, "source-node");
  const installed = join(directory, "installed-node");
  mkdirSync(source);
  mkdirSync(installed);
  writeFileSync(join(source, "unkernel.wasm"), "pack-copy");
  writeFileSync(join(installed, "unkernel.wasm"), "pack-copy");
  assert.throws(() => assertKernelsMatch(source, installed, configuration.kernelFile), /build-selected kernel/);
  writeFileSync(join(source, "unkernel.wasm"), "env-selected");
  writeFileSync(join(installed, "unkernel.wasm"), "env-selected");
  assert.doesNotThrow(() => assertKernelsMatch(source, installed, configuration.kernelFile));

  process.env.UNKERNEL_KERNEL_FILE = "build/shell-selected.wasm";
  const shellConfiguration = await buildConfiguration(directory);
  assert.equal(shellConfiguration.kernelFile, join(directory, "build/shell-selected.wasm"));
  assert.throws(
    () => releaseBuild({ mode: "rc", sha, timestamp: stamp, dirty: false, env: shellConfiguration.env }),
    /UNKERNEL_KERNEL_FILE/,
  );
});

test("checkout git state ignores inherited GIT_* variables and uses the explicit checkout root", t => {
  const directory = fixture(t);
  const current = join(directory, "current");
  const other = join(directory, "other");
  mkdirSync(current);
  mkdirSync(other);
  for (const repository of [current, other]) {
    git(repository, ["init", "-q"]);
    writeFileSync(join(repository, "tracked.txt"), repository + "\n");
    git(repository, ["add", "."]);
    git(repository, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "initial"]);
  }
  const currentHead = git(current, ["rev-parse", "HEAD"]);
  const otherHead = git(other, ["rev-parse", "HEAD"]);
  assert.notEqual(currentHead, otherHead);
  writeFileSync(join(current, "dirty.txt"), "uncommitted\n");
  const hostile = {
    ...process.env,
    GIT_DIR: join(other, ".git"),
    GIT_WORK_TREE: other,
    GIT_INDEX_FILE: join(other, ".git", "index"),
  };
  assert.equal(checkoutHead(current, hostile), currentHead);
  assert.equal(checkoutDirty(current, hostile), true);
  rmSync(join(current, "dirty.txt"));
  assert.equal(checkoutDirty(current, hostile), false);
});

test("a failed download, checksum or re-verification removes the published release without masking the error", async () => {
  const build = releaseBuild({ mode: "rc", sha, timestamp: stamp, dirty: false, env: {} });
  const kernels = { "unkernel.wasm": "c".repeat(64), "unkernel-memory64.wasm": "d".repeat(64) };
  for (const failure of ["release download failed", "Release asset changed: fabric-cli.tgz", "re-verification failed"]) {
    const calls = [];
    const run = (...args) => {
      if (args[0] === "repo") return "PRIVATE";
      if (args[0] === "api") return sha;
      calls.push(args);
      return args[0] === "release" && args[1] === "create" ? "https://example.invalid/release" : "";
    };
    await assert.rejects(
      publishPrerelease(run, build, ["fabric-cli.tgz"], kernels, async () => { throw new Error(failure); }),
      error => { assert.equal(error.message, failure); return true; },
    );
    assert.deepEqual(calls.at(-1), [
      "release", "delete", build.tag, "--repo", "ScriptedAlchemy/unkernel-runner-lab", "--yes", "--cleanup-tag",
    ]);
  }
});

test("a failed release cleanup does not mask the original publication failure", async (t) => {
  const build = releaseBuild({ mode: "rc", sha, timestamp: stamp, dirty: false, env: {} });
  const calls = [];
  const run = (...args) => {
    if (args[0] === "repo") return "PRIVATE";
    if (args[0] === "api") return sha;
    calls.push(args);
    if (args[0] === "release" && args[1] === "delete") throw new Error("cleanup unavailable");
    return args[0] === "release" && args[1] === "create" ? "https://example.invalid/release" : "";
  };
  t.mock.method(console, "error", () => {});
  await assert.rejects(
    publishPrerelease(run, build, [], { "unkernel.wasm": "c".repeat(64) }, async () => {
      throw new Error("original verification failure");
    }),
    /original verification failure/,
  );
  assert.deepEqual(calls.at(-1), [
    "release", "delete", build.tag, "--repo", "ScriptedAlchemy/unkernel-runner-lab", "--yes", "--cleanup-tag",
  ]);
});

test("a successful publication keeps its release", async () => {
  const build = releaseBuild({ mode: "experimental", sha, timestamp: stamp, dirty: false, env: {} });
  const calls = [];
  const run = (...args) => {
    if (args[0] === "repo") return "PRIVATE";
    if (args[0] === "api") return sha;
    calls.push(args);
    return args[0] === "release" && args[1] === "create" ? "https://example.invalid/release" : "";
  };
  let seen;
  const url = await publishPrerelease(run, build, [], { "unkernel.wasm": "c".repeat(64) }, async value => { seen = value; });
  assert.equal(url, "https://example.invalid/release");
  assert.equal(seen, url);
  assert.equal(calls.some(args => args[1] === "delete"), false);
});

test("preflight evidence rejects invented guest exits and requires refusal", () => {
  assert.doesNotThrow(() => assertPreflightJob({
    state: "refused", problem: "No running Fabric provider matches missing.",
  }));
  for (const job of [
    { state: "failed", exitCode: 1, problem: "No running Fabric provider" },
    { state: "refused", exitCode: 1, problem: "No running Fabric provider" },
    { state: "refused", problem: "something else" },
    undefined,
  ]) {
    assert.throws(() => assertPreflightJob(job), /preflight|refused|provider reason/);
  }
});

test("a deterministic missing-provider CLI probe records a refused job without an exit code", t => {
  const directory = fixture(t);
  const project = join(directory, "project");
  mkdirSync(project);
  const fakeCli = join(directory, "fake-fabric");
  const jobId = "11111111-2222-3333-4444-555555555555";
  writeFileSync(fakeCli, `#!/usr/bin/env node
const { statSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "run") {
  if (statSync(process.env.FABRIC_HOME).mode & 0o077) process.exit(2);
  process.stderr.write("fabric: job ${jobId} · guest · no project mount\\n");
  process.stderr.write("fabric: No running Fabric provider matches missing.\\n");
  process.exit(1);
}
if (args[0] === "inspect") {
  process.stdout.write(JSON.stringify({
    id: "${jobId}", state: "refused", problem: "No running Fabric provider matches missing.",
  }));
}
if (args[0] === "explain") process.stdout.write("refused: No running Fabric provider matches missing.\\n");
`);
  chmodSync(fakeCli, 0o755);
  assert.doesNotThrow(() => verifyPreflight(fakeCli, project, { PATH: process.env.PATH }));
});
