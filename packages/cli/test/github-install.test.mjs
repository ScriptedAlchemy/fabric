import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { mainModule } from "../src/build-dir.ts";

const installer = fileURLToPath(new URL("../install.sh", import.meta.url));
const repository = "ScriptedAlchemy/unkernel-runner-lab";
const packages = ["application", "bench", "cli", "client", "contract", "guest", "peer", "provider"];
const tag = "fabric-1.2.3-rc.1";
const version = "1.2.3-rc.1";

const cliMain = `
const args = process.argv.slice(2);
if (args[0] === "doctor") {
  console.log("doctor ok");
  if (process.env.FABRIC_NATIVE_IMAGE_DIR) console.log("native-vm (native) ready via fixture");
  process.exit(0);
}
console.log(JSON.stringify({ args, releaseDir: process.env.FABRIC_RELEASE_DIR ?? null }));
`;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "fabric-github-install-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function hostVariant() {
  let variant = process.arch === "x64" ? "x86_64" : "arm64";
  if (process.platform === "linux" && process.arch === "arm64" && execFileSync("getconf", ["PAGESIZE"], { encoding: "utf8" }).trim() === "65536") {
    variant = "arm64-64k";
  }
  return variant;
}

function git(cwd, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const result = spawnSync("git", ["-c", "core.hooksPath=", "-c", "commit.gpgsign=false", ...args], { cwd, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

async function makeCheckout(root, name = "native-checkout") {
  const checkout = join(root, name);
  await mkdir(join(checkout, "scripts"), { recursive: true });
  await writeFile(join(checkout, "scripts", "build-native-vm-image.sh"), `#!/bin/sh
set -eu
if [ -n "\${FABRIC_NATIVE_TEST_LOG:-}" ]; then printf '%s\\n' "$0" >> "$FABRIC_NATIVE_TEST_LOG"; fi
mkdir -p "$NATIVE_VM_IMAGE_DIR"
printf '{"variant":"%s"}\\n' "$1" > "$NATIVE_VM_IMAGE_DIR/manifest.json"
`, { mode: 0o755 });
  await writeFile(join(checkout, "scripts", "build-native.mjs"), `import { appendFileSync } from "node:fs";
if (process.env.FABRIC_NATIVE_TEST_LOG) appendFileSync(process.env.FABRIC_NATIVE_TEST_LOG, process.argv[1] + "\\n");
`, { mode: 0o755 });
  git(checkout, ["init", "-q"]);
  git(checkout, ["add", "."]);
  git(checkout, ["-c", "user.email=test@example.invalid", "-c", "user.name=Fabric Test", "commit", "-q", "-m", "checkout"]);
  return { checkout, head: git(checkout, ["rev-parse", "HEAD"]) };
}

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

async function hashFile(path) {
  return sha256(await readFile(path));
}

async function makeTarball(root, name, packageVersion, archiveVersion = packageVersion, bundle = false) {
  const packageDir = join(root, "source", name, "package");
  await mkdir(packageDir, { recursive: true });
  await writeFile(join(packageDir, "package.json"), JSON.stringify({ name: `@fabric/${name}`, version: packageVersion }));
  if (name === "cli") {
    await mkdir(join(packageDir, "dist", "cli"), { recursive: true });
    await writeFile(join(packageDir, "dist", "cli", "main.mjs"), bundle ? updateEntry : cliMain);
    if (bundle) await copyFile(mainModule, join(packageDir, "dist", "cli", "bundle.mjs"));
  }
  const archive = `fabric-${name}-${archiveVersion}.tgz`;
  const result = spawnSync("tar", ["-czf", join(root, "server", archive), "-C", join(root, "source", name), "package"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return archive;
}

async function makeServer(root, options = {}) {
  const server = join(root, "server");
  await mkdir(server, { recursive: true });
  const releaseVersion = options.version ?? version;
  const assets = [];
  for (const name of packages) {
    assets.push(await makeTarball(root, name, options.packageVersions?.[name] ?? releaseVersion, releaseVersion, options.bundle));
  }
  await copyFile(installer, join(server, "install.sh"));
  assets.push("install.sh");
  const manifest = (await Promise.all(assets.map(async asset => `${await hashFile(join(server, asset))}  ${asset}`))).join("\n") + "\n";
  await writeFile(join(server, "SHA256SUMS"), manifest);

  if (options.checksum) {
    await appendFile(join(server, `fabric-cli-${releaseVersion}.tgz`), "corrupt-byte");
  }
  if (options.missing) await rm(join(server, `fabric-contract-${releaseVersion}.tgz`));
  if (options.mixed) {
    const oldPeer = join(server, `fabric-peer-${releaseVersion}.tgz`);
    const mixedPeer = `fabric-peer-9.9.9.tgz`;
    await rename(oldPeer, join(server, mixedPeer));
    const manifestPath = join(server, "SHA256SUMS");
    const manifest = await readFile(manifestPath, "utf8");
    await writeFile(manifestPath, manifest.replace(`fabric-peer-${releaseVersion}.tgz`, mixedPeer));
  }
  if (options.extra) await writeFile(join(server, "extra-asset.txt"), "not in the manifest");
  if (options.symlink) await symlink("install.sh", join(server, "install-link.sh"));
  return server;
}

async function makeFakeBin(root, server) {
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  const ghLog = join(root, "gh-args.log");
  const npmLog = join(root, "npm-args.log");
  await writeFile(join(bin, "gh"), `#!/bin/sh
set -eu
printf '<%s>\\n' "$@" >> "$FAKE_GH_LOG"
[ "$1" = release ]
[ "$2" = download ]
[ "$3" = "$FAKE_GH_TAG" ]
shift 3
repo=
dir=
patterns=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo) repo=$2; shift 2 ;;
    --dir) dir=$2; shift 2 ;;
    --pattern) patterns="$patterns $2"; shift 2 ;;
    *) echo "unexpected gh argument: $1" >&2; exit 2 ;;
  esac
done
[ "$repo" = "$FAKE_GH_REPO" ]
[ -n "$dir" ]
mkdir -p "$dir"
if [ -n "$patterns" ]; then
  for file in $patterns; do cp -P "$FAKE_RELEASE_SERVER/$file" "$dir/"; done
else
  cp -R "$FAKE_RELEASE_SERVER"/. "$dir"/
fi
`, { mode: 0o755 });
  await writeFile(join(bin, "npm"), `#!/bin/sh
set -eu
printf '<%s>\\n' "$@" >> "$FAKE_NPM_LOG"
prefix=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --prefix) prefix=$2; shift 2 ;;
    --) shift; break ;;
    *) shift ;;
  esac
done
[ -n "$prefix" ]
mkdir -p "$prefix/node_modules/@fabric"
install_tarball() {
  archive=$1
  name=$(tar -xOf "$archive" package/package.json | node -e 'let data=""; process.stdin.on("data", chunk => data += chunk).on("end", () => process.stdout.write(JSON.parse(data).name))')
  package_name=\${name#@fabric/}
  destination="$prefix/node_modules/@fabric/$package_name"
  mkdir -p "$destination"
  tar -xzf "$archive" -C "$destination" --strip-components=1
}
for archive in "$@"; do
  case "$archive" in
    *.tgz) install_tarball "$archive" ;;
    http://*|https://*)
      [ -n "\${FAKE_PREVIEW_SERVER:-}" ]
      for tarball in "$FAKE_PREVIEW_SERVER"/fabric-*.tgz; do
        if [ -f "$tarball" ]; then install_tarball "$tarball"; fi
      done
      ;;
  esac
done
`, { mode: 0o755 });
  return { bin, ghLog, npmLog };
}

async function runInstall(root, server, args = ["--github", tag], options = {}) {
  const prefix = options.prefix ?? join(root, "prefix");
  await mkdir(prefix, { recursive: true });
  const { bin, ghLog, npmLog } = await makeFakeBin(root, server);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FABRIC_INSTALL_PREFIX: prefix,
    FAKE_RELEASE_SERVER: server,
    FAKE_GH_LOG: ghLog,
    FAKE_NPM_LOG: npmLog,
    FAKE_GH_TAG: options.ghTag ?? tag,
    FAKE_GH_REPO: repository,
    ...(options.env ?? {}),
  };
  const script = options.script ?? installer;
  const result = spawnSync("sh", [script, ...args], { env, encoding: "utf8" });
  return { result, prefix, env, ghLog, npmLog };
}

async function readArgsLog(path) {
  return (await readFile(path, "utf8")).trim().split("\n").map(line => line.slice(1, -1));
}

test("github installation verifies the exact release, retains it privately and keeps fabric add inputs", async t => {
  const root = await fixture(t);
  const server = await makeServer(root);
  const { result, prefix, env, ghLog, npmLog } = await runInstall(root, server);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /doctor ok/);

  const installDir = join(prefix, "lib", "fabric-cli");
  const releaseDir = join(installDir, "release");
  const ghArgs = await readArgsLog(ghLog);
  assert.deepEqual(ghArgs, [
    "release", "download", tag,
    "--repo", repository,
    "--dir", releaseDir,
  ]);

  const releaseEntries = (await readdir(releaseDir)).sort();
  const expectedEntries = (await readdir(server)).sort();
  assert.deepEqual(releaseEntries, expectedEntries);
  assert.deepEqual(releaseEntries, [
    "SHA256SUMS",
    ...packages.map(name => `fabric-${name}-${version}.tgz`),
    "install.sh",
  ].sort());
  for (const name of releaseEntries) {
    const info = await stat(join(releaseDir, name));
    assert.ok(info.isFile(), `${name} must be a regular file`);
  }

  const manifest = await readFile(join(releaseDir, "SHA256SUMS"), "utf8");
  const manifestLines = manifest.trim().split("\n");
  assert.equal(manifestLines.length, 9);
  const manifestAssets = [];
  for (const line of manifestLines) {
    assert.match(line, /^[0-9a-f]{64}  [^/]+$/);
    const [expected, asset] = [line.slice(0, 64), line.slice(66)];
    manifestAssets.push(asset);
    assert.equal(await hashFile(join(releaseDir, asset)), expected);
  }
  assert.deepEqual(manifestAssets.sort(), ["install.sh", ...packages.map(name => `fabric-${name}-${version}.tgz`)].sort());

  const installEntries = await readdir(installDir);
  assert.equal(installEntries.some(name => name.startsWith(".setup.")), false);
  assert.deepEqual(installEntries.sort(), ["app", "fabric", "node", "release", "runtime"].sort());

  const bin = join(prefix, "bin", "fabric");
  const [binInfo, launcherInfo] = await Promise.all([stat(bin), stat(join(installDir, "fabric"))]);
  assert.equal(binInfo.ino, launcherInfo.ino);

  const npmArgs = await readArgsLog(npmLog);
  assert.ok(npmArgs.includes("--prefix"));
  assert.ok(npmArgs.includes(join(installDir, "app")));
  for (const name of packages) {
    assert.ok(npmArgs.includes(join(releaseDir, `fabric-${name}-${version}.tgz`)));
  }

  const launched = spawnSync(bin, ["print-release"], { env, encoding: "utf8" });
  assert.equal(launched.status, 0, launched.stderr);
  assert.equal(JSON.parse(launched.stdout).releaseDir, releaseDir);
});

for (const [scenario, pattern] of [
  ["checksum", /SHA-256 mismatch for fabric-cli-/],
  ["missing", /SHA256SUMS lists a missing file: fabric-contract-/],
  ["mixed", /same release.*fabric-peer-/],
  ["extra", /Release directory must contain exactly SHA256SUMS/],
  ["symlink", /Release directory contains a symlink: install-link\.sh/],
]) {
  test(`github ${scenario} failure removes the new install and preserves unrelated prefix files`, async t => {
    const root = await fixture(t);
    const server = await makeServer(root, { [scenario]: true, mixed: scenario === "mixed" });
    const prefix = join(root, "prefix");
    await mkdir(join(prefix, "bin"), { recursive: true });
    await writeFile(join(prefix, "keep.txt"), "keep");
    const { result } = await runInstall(root, server, ["--github", tag], { prefix });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, pattern);
    await assert.rejects(stat(join(prefix, "bin", "fabric")), { code: "ENOENT" });
    await assert.rejects(stat(join(prefix, "lib", "fabric-cli")), { code: "ENOENT" });
    assert.equal(await readFile(join(prefix, "keep.txt"), "utf8"), "keep");
  });
}

test("an existing fabric command is preserved and github is never called", async t => {
  const root = await fixture(t);
  const server = await makeServer(root);
  const prefix = join(root, "prefix");
  const bin = join(prefix, "bin", "fabric");
  await mkdir(dirname(bin), { recursive: true });
  await writeFile(bin, "existing-command", { mode: 0o755 });
  const { result, ghLog } = await runInstall(root, server, ["--github", tag], { prefix });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /already exists/);
  assert.equal(await readFile(bin, "utf8"), "existing-command");
  await assert.rejects(stat(join(prefix, "lib", "fabric-cli")), { code: "ENOENT" });
  await assert.rejects(stat(ghLog), { code: "ENOENT" });
});

test("github and release modes are mutually exclusive", async t => {
  const root = await fixture(t);
  const server = await makeServer(root);
  const release = join(root, "release");
  await mkdir(release);
  const { result, ghLog } = await runInstall(root, server, ["--github", tag, "--release", release]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /mutually exclusive/);
  await assert.rejects(stat(ghLog), { code: "ENOENT" });
});

test("github can still combine with native-from validation and the native setup path", async t => {
  const root = await fixture(t);
  const server = await makeServer(root);
  const checkout = join(root, "native-checkout");
  await mkdir(join(checkout, "scripts"), { recursive: true });
  await writeFile(join(checkout, "scripts", "build-native-vm-image.sh"), `#!/bin/sh
set -eu
mkdir -p "$NATIVE_VM_IMAGE_DIR"
printf '{"variant":"%s"}\\n' "$1" > "$NATIVE_VM_IMAGE_DIR/manifest.json"
`, { mode: 0o755 });
  await writeFile(join(checkout, "scripts", "build-native.mjs"), "", { mode: 0o755 });
  const { result, prefix } = await runInstall(root, server, ["--native-from", checkout, "--github", tag]);
  assert.equal(result.status, 0, result.stderr);
  const installDir = join(prefix, "lib", "fabric-cli");
  assert.equal(JSON.parse(await readFile(join(installDir, "native-vm", "manifest.json"), "utf8")).variant, hostVariant());
  assert.match(result.stdout, /native-vm \(native\) ready via fixture/);
});

test("installer rejects empty option values before choosing a mode or running tools", async t => {
  const root = await fixture(t);
  const server = await makeServer(root);
  const prefix = join(root, "prefix");
  for (const [option, pattern] of [
    ["--native-from", /--native-from needs a non-empty checkout path/],
    ["--github", /--github needs a non-empty tag/],
    ["--release", /--release needs a non-empty directory/],
    ["--preview", /--preview needs a non-empty commit/],
  ]) {
    const { result, ghLog, npmLog } = await runInstall(root, server, [option, ""], { prefix });
    assert.notEqual(result.status, 0, option);
    assert.match(result.stderr, pattern, option);
    await assert.rejects(stat(ghLog), { code: "ENOENT" }, option);
    await assert.rejects(stat(npmLog), { code: "ENOENT" }, option);
    await assert.rejects(stat(join(prefix, "bin", "fabric")), { code: "ENOENT" }, option);
    await assert.rejects(stat(join(prefix, "lib", "fabric-cli")), { code: "ENOENT" }, option);
  }
});

test("github rejects option-like and invalid tags before invoking gh", async t => {
  const root = await fixture(t);
  const server = await makeServer(root);
  for (const bad of ["-oops", "--release", "fabric..tag", "fabric/", "fabric/.hidden", ".hidden", "fabric.lock", "fabric tag", "a".repeat(129)]) {
    const { result, ghLog, npmLog } = await runInstall(root, server, ["--github", bad], { ghTag: bad });
    assert.notEqual(result.status, 0, bad);
    assert.match(result.stderr, /Use a valid GitHub release tag/, bad);
    await assert.rejects(stat(ghLog), { code: "ENOENT" }, bad);
    await assert.rejects(stat(npmLog), { code: "ENOENT" }, bad);
  }
});

test("github binds the requested tag to the manifest release version", async t => {
  const root = await fixture(t);
  const server = await makeServer(root);
  const mismatch = "fabric-1.2.3-rc.2";
  const { result, prefix, ghLog } = await runInstall(root, server, ["--github", mismatch], { ghTag: mismatch });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not match the release version fabric-1\.2\.3-rc\.1/);
  assert.equal((await readArgsLog(ghLog))[2], mismatch);
  await assert.rejects(stat(join(prefix, "bin", "fabric")), { code: "ENOENT" });
  await assert.rejects(stat(join(prefix, "lib", "fabric-cli")), { code: "ENOENT" });
});

test("github rejects an installed package whose version differs from the release", async t => {
  const root = await fixture(t);
  const server = await makeServer(root, { packageVersions: { peer: "9.9.9" } });
  const { result, prefix } = await runInstall(root, server);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Expected @fabric\/peer version 1\.2\.3-rc\.1, found 9\.9\.9/);
  await assert.rejects(stat(join(prefix, "bin", "fabric")), { code: "ENOENT" });
  await assert.rejects(stat(join(prefix, "lib", "fabric-cli")), { code: "ENOENT" });
});

test("github verifies the running installer against the SHA256SUMS install.sh entry", async t => {
  const root = await fixture(t);
  const server = await makeServer(root);
  const script = join(root, "tampered-install.sh");
  await copyFile(installer, script);
  await appendFile(script, "\n# changed after checksum\n");
  const { result, prefix } = await runInstall(root, server, ["--github", tag], { script });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /running installer does not match the SHA256SUMS install\.sh entry/);
  await assert.rejects(stat(join(prefix, "bin", "fabric")), { code: "ENOENT" });
  await assert.rejects(stat(join(prefix, "lib", "fabric-cli")), { code: "ENOENT" });
});

test("preview installation binds installed packages to the preview version", async t => {
  const sha = "a".repeat(40);
  const other = "b".repeat(40);
  const rootMismatch = await fixture(t);
  const serverMismatch = await makeServer(rootMismatch, { version: `0.0.0-preview.${other}` });
  const mismatch = await runInstall(rootMismatch, serverMismatch, ["--preview", sha], { env: { FAKE_PREVIEW_SERVER: serverMismatch } });
  assert.notEqual(mismatch.result.status, 0);
  assert.match(mismatch.result.stderr, new RegExp(`Expected @fabric/application version 0\\.0\\.0-preview\\.${sha}, found 0\\.0\\.0-preview\\.${other}`));
  await assert.rejects(stat(join(mismatch.prefix, "bin", "fabric")), { code: "ENOENT" });
  await assert.rejects(stat(join(mismatch.prefix, "lib", "fabric-cli")), { code: "ENOENT" });

  const rootMatch = await fixture(t);
  const serverMatch = await makeServer(rootMatch, { version: `0.0.0-preview.${sha}` });
  const success = await runInstall(rootMatch, serverMatch, ["--preview", sha], { env: { FAKE_PREVIEW_SERVER: serverMatch } });
  assert.equal(success.result.status, 0, success.result.stderr);
  assert.equal(JSON.parse(await readFile(join(success.prefix, "lib", "fabric-cli", "app", "node_modules", "@fabric", "cli", "package.json"), "utf8")).version, `0.0.0-preview.${sha}`);
});

test("native-from requires matching short release commits in github and release modes", async t => {
  const root = await fixture(t);
  const checkout = await makeCheckout(root);
  const short = checkout.head.slice(0, 12);
  const otherShort = (short[0] === "0" ? "1" : "0") + short.slice(1);
  const releaseVersion = `0.0.0-rc.20261215T000000Z.g${otherShort}`;
  const releaseTag = `fabric-${releaseVersion}`;
  const server = await makeServer(root, { version: releaseVersion });

  const githubRun = await runInstall(root, server, ["--native-from", checkout.checkout, "--github", releaseTag], { ghTag: releaseTag });
  assert.notEqual(githubRun.result.status, 0);
  assert.match(githubRun.result.stderr, new RegExp(`native checkout must match the release commit ${otherShort}`));
  await assert.rejects(stat(join(githubRun.prefix, "bin", "fabric")), { code: "ENOENT" });
  await assert.rejects(stat(join(githubRun.prefix, "lib", "fabric-cli")), { code: "ENOENT" });

  const releaseRun = await runInstall(root, server, ["--native-from", checkout.checkout, "--release", server], { prefix: join(root, "release-prefix") });
  assert.notEqual(releaseRun.result.status, 0);
  assert.match(releaseRun.result.stderr, new RegExp(`native checkout must match the release commit ${otherShort}`));
  await assert.rejects(stat(join(releaseRun.prefix, "bin", "fabric")), { code: "ENOENT" });
  await assert.rejects(stat(join(releaseRun.prefix, "lib", "fabric-cli")), { code: "ENOENT" });
});

test("native-from accepts a matching short release commit and rejects a mismatched preview commit", async t => {
  const root = await fixture(t);
  const checkout = await makeCheckout(root);
  const releaseVersion = `0.0.0-rc.20261215T000000Z.g${checkout.head.slice(0, 12)}`;
  const releaseTag = `fabric-${releaseVersion}`;
  const server = await makeServer(root, { version: releaseVersion });
  const log = join(root, "native.log");
  const { result, prefix } = await runInstall(root, server, ["--native-from", checkout.checkout, "--github", releaseTag], {
    ghTag: releaseTag,
    env: { FABRIC_NATIVE_TEST_LOG: log },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(await readFile(join(prefix, "lib", "fabric-cli", "native-vm", "manifest.json"), "utf8")).variant, hostVariant());
  assert.ok((await readFile(log, "utf8")).includes(join(checkout.checkout, "scripts", "build-native-vm-image.sh")));

  const preview = await runInstall(root, server, ["--native-from", checkout.checkout, "--preview", "f".repeat(40)], {
    prefix: join(root, "preview-prefix"),
  });
  assert.notEqual(preview.result.status, 0);
  assert.match(preview.result.stderr, /native checkout must match the preview commit f{40}/);
  await assert.rejects(stat(join(preview.prefix, "bin", "fabric")), { code: "ENOENT" });
  await assert.rejects(stat(join(preview.prefix, "lib", "fabric-cli")), { code: "ENOENT" });
});

const updateEntry = `if (process.argv[2] === "doctor") { console.log("doctor ok"); process.exit(0); }
await import("./bundle.mjs");
`;

async function updateFixture(t, options = {}) {
  const root = await realpath(await fixture(t));
  const server = await makeServer(root, { bundle: true, ...options });
  const { bin, ghLog, npmLog } = await makeFakeBin(root, server);
  const prefix = join(root, "prefix");
  const installDir = join(prefix, "lib", "fabric-cli");
  const cli = join(installDir, "app", "node_modules", "@fabric", "cli");
  await mkdir(join(installDir, "runtime", "bin"), { recursive: true });
  await symlink(process.execPath, join(installDir, "runtime", "bin", "node"));
  await symlink("runtime/bin/node", join(installDir, "node"));
  await mkdir(join(cli, "dist", "cli"), { recursive: true });
  await writeFile(join(cli, "package.json"), JSON.stringify({ name: "@fabric/cli", version: "1.0.0" }));
  await copyFile(mainModule, join(cli, "dist", "cli", "main.mjs"));
  const script = await readFile(installer, "utf8");
  const launcher = script.split("<<'LAUNCH'\n")[1].split("\nLAUNCH\n")[0] + "\n";
  await writeFile(join(installDir, "fabric"), launcher, { mode: 0o755 });
  await mkdir(join(prefix, "bin"));
  const command = join(prefix, "bin", "fabric");
  await (options.copiedCommand ? copyFile : link)(join(installDir, "fabric"), command);
  const home = join(root, "home");
  await mkdir(home);
  await writeFile(join(home, "membership.json"), "enrolled");
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, FABRIC_HOME: home,
    FAKE_RELEASE_SERVER: server, FAKE_GH_TAG: tag, FAKE_GH_REPO: repository,
    FAKE_GH_LOG: ghLog, FAKE_NPM_LOG: npmLog,
  };
  const update = (args = ["--github", tag]) => spawnSync(command, ["update", ...args], { env, encoding: "utf8" });
  const installedVersion = async () => JSON.parse(await readFile(join(cli, "package.json"), "utf8")).version;
  const ghCalls = () => readArgsLog(ghLog).catch(error => { if (error.code === "ENOENT") return []; throw error; });
  return { root, server, prefix, installDir, command, home, update, installedVersion, ghCalls, bin };
}

async function assertNoStaging(prefix) {
  assert.deepEqual((await readdir(join(prefix, "lib"))).sort(), ["fabric-cli"]);
}

test("update swaps a managed installation in place and can run again from the result", async t => {
  const { prefix, installDir, command, home, update, installedVersion, ghCalls } = await updateFixture(t);
  const before = await stat(command);

  for (const round of [1, 2]) {
    const result = update();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`Updated ${command} to ${tag}\\.`));
    assert.equal(await installedVersion(), version);
    const [after, launcher] = await Promise.all([stat(command), stat(join(installDir, "fabric"))]);
    assert.equal(after.ino, before.ino, `round ${round} keeps the command inode`);
    assert.equal(launcher.ino, before.ino);
    assert.equal((await readdir(join(installDir, "release"))).length, 10);
    await assertNoStaging(prefix);
  }
  const calls = await ghCalls();
  assert.equal(calls.filter(arg => arg === "download").length, 4);
  assert.deepEqual(calls.slice(0, 11), ["release", "download", tag, "--repo", repository, "--pattern", "install.sh",
    "--pattern", "SHA256SUMS", "--dir", join(prefix, "lib", ".fabric-update", "download")]);
  assert.equal(await readFile(join(home, "membership.json"), "utf8"), "enrolled");
});

test("update refuses an invalid tag before gh", async t => {
  const { update, ghCalls, installedVersion } = await updateFixture(t);
  for (const bad of ["-oops", "fabric..tag", "fabric/", ".hidden", "fabric.lock"]) {
    const result = update([`--github=${bad}`]);
    assert.equal(result.status, 2, bad);
    assert.match(result.stderr, /Use a valid GitHub release tag/);
  }
  assert.deepEqual(await ghCalls(), []);
  assert.equal(await installedVersion(), "1.0.0");
});

for (const [scenario, tamper, pattern] of [
  ["tampered", server => appendFile(join(server, "install.sh"), "\ntouch \"$FABRIC_HOME/ran\"\n"), /install\.sh SHA-256 mismatch/],
  ["repeated", async server => appendFile(join(server, "SHA256SUMS"), (await readFile(join(server, "SHA256SUMS"), "utf8")).split("\n").find(line => line.endsWith("  install.sh")) + "\n"), /install\.sh is missing, repeated/],
  ["linked", async server => { await rm(join(server, "install.sh")); await symlink(installer, join(server, "install.sh")); }, /install\.sh is not a regular file/],
]) {
  test(`update refuses a ${scenario} installer before running it`, async t => {
    const { server, prefix, home, update, ghCalls, installedVersion } = await updateFixture(t);
    await tamper(server);
    const result = update();
    assert.equal(result.status, 1);
    assert.match(result.stderr, pattern);
    assert.equal((await ghCalls()).filter(arg => arg === "download").length, 1, "only the installer download ran");
    await assert.rejects(lstat(join(home, "ran")), { code: "ENOENT" });
    assert.equal(await installedVersion(), "1.0.0");
    await assertNoStaging(prefix);
  });
}

test("a failed package check keeps the previous command", async t => {
  const { prefix, command, update, installedVersion } = await updateFixture(t, { packageVersions: { cli: "9.9.9" } });
  const before = await stat(command);
  const result = update();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Expected @fabric\/cli version 1\.2\.3-rc\.1, found 9\.9\.9/);
  assert.equal(await installedVersion(), "1.0.0");
  assert.equal((await stat(command)).ino, before.ino);
  await assertNoStaging(prefix);
});

test("update refuses a command that is not the installation's launcher before gh", async t => {
  const { prefix, update, ghCalls, installedVersion } = await updateFixture(t, { copiedCommand: true });
  const result = update();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is not the launcher of/);
  assert.deepEqual(await ghCalls(), []);
  assert.equal(await installedVersion(), "1.0.0");
  await assertNoStaging(prefix);
});

test("update leaves another operation's staging and unknown installation files alone", async t => {
  const { prefix, installDir, update, ghCalls } = await updateFixture(t);
  const staging = join(prefix, "lib", ".fabric-update");
  await mkdir(staging);
  await writeFile(join(staging, "owner"), "2147483647");
  assert.match(update().stderr, /interrupted update/);
  assert.equal(await readFile(join(staging, "owner"), "utf8"), "2147483647");
  await writeFile(join(installDir, "other"), "keep");
  assert.match(update().stderr, /Unexpected: other/);
  assert.equal(await readFile(join(installDir, "other"), "utf8"), "keep");
  assert.deepEqual(await ghCalls(), []);
});

test("cancellation of a release download leaves the command usable", async t => {
  const { bin, prefix, update, installedVersion, command } = await updateFixture(t);
  await writeFile(join(bin, "gh"), '#!/bin/sh\nkill -TERM "$PPID"\n');
  assert.equal(update().status, 143);
  assert.equal(await installedVersion(), "1.0.0");
  assert.equal(spawnSync(command, ["help", "update"]).status, 0);
  await assertNoStaging(prefix);
});
