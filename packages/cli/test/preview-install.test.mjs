import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFile, cp, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { publishedNames } from "../../../scripts/package-scope.mjs";
import { downloadSignedPreview } from "../src/preview-release.ts";
import { listenControl } from "../src/control-socket.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";
import { mainModule } from "../src/build-dir.ts";
import { launchdPlist, serviceLayout, systemdUnit } from "../src/service.ts";
import { previewOrigin, previewSigner } from "./support/sigstore-preview.mjs";

const installer = fileURLToPath(new URL("../install.sh", import.meta.url));
const packages = publishedNames.map(pkg => pkg.slice("@fabric/".length));
const native = `native-${process.platform}-${process.arch}`;
const commit = "a".repeat(40);
const version = "0.0.0-preview." + commit;

const cliMain = `
const args = process.argv.slice(2);
if (args[0] === "doctor") {
  console.log("doctor ok");
  process.exit(0);
}
console.log(JSON.stringify({ args, releaseDir: process.env.FABRIC_RELEASE_DIR ?? null }));
`;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "fabric-preview-install-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function makeTarball(root, name, packageVersion, archiveVersion = packageVersion, bundle = false) {
  const packageDir = join(root, "source", name, "package");
  await mkdir(packageDir, { recursive: true });
  await writeFile(join(packageDir, "package.json"), JSON.stringify({ name: `@fabric/${name}`, version: packageVersion }));
  if (name === "cli") {
    await mkdir(join(packageDir, "dist", "cli"), { recursive: true });
    await copyFile(installer, join(packageDir, "install.sh"));
    await writeFile(join(packageDir, "dist", "cli", "main.mjs"), bundle ? updateEntry : cliMain);
    if (bundle) await copyFile(mainModule, join(packageDir, "dist", "cli", "bundle.mjs"));
  }
  const archive = `fabric-${name}-${archiveVersion}.tgz`;
  const result = spawnSync("tar", ["-czf", join(root, "server", archive), "-C", join(root, "source", name), "package"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

async function makeServer(root, options = {}) {
  const server = join(root, "server");
  await mkdir(server, { recursive: true });
  const releaseVersion = options.version ?? version;
  for (const name of packages) {
    if (options.native === false && name === native) continue;
    await makeTarball(root, name, options.packageVersions?.[name] ?? releaseVersion, releaseVersion, options.bundle);
  }
  return server;
}

async function makeFakeBin(root) {
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  const npmLog = join(root, "npm-args.log");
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
if [ "$#" -eq 0 ] && [ -f "$prefix/package.json" ]; then
  # install.sh --release names its tarballs in package.json.
  set -- $(node -e 'for (const spec of Object.values(require(process.argv[1]).dependencies)) console.log(spec.slice(5))' "$prefix/package.json")
fi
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
  return { bin, npmLog };
}

async function runInstall(root, server, args = ["--preview", commit], options = {}) {
  const prefix = options.prefix ?? join(root, "prefix");
  await mkdir(prefix, { recursive: true });
  const { bin, npmLog } = await makeFakeBin(root);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FABRIC_INSTALL_PREFIX: prefix,
    FAKE_NPM_LOG: npmLog,
    ...(options.env ?? {}),
  };
  const script = options.script ?? installer;
  const result = spawnSync("sh", [script, ...args], { env, encoding: "utf8" });
  return { result, prefix, env, npmLog };
}

async function readArgsLog(path) {
  return (await readFile(path, "utf8")).trim().split("\n").map(line => line.slice(1, -1));
}

test("installer rejects empty option values before choosing a mode or running tools", async t => {
  const root = await fixture(t);
  const server = await makeServer(root);
  const prefix = join(root, "prefix");
  for (const [option, pattern] of [
    ["--release", /--release needs a non-empty directory/],
    ["--preview", /--preview needs a non-empty commit/],
  ]) {
    const { result, npmLog } = await runInstall(root, server, [option, ""], { prefix });
    assert.notEqual(result.status, 0, option);
    assert.match(result.stderr, pattern, option);
    await assert.rejects(stat(npmLog), { code: "ENOENT" }, option);
    await assert.rejects(stat(join(prefix, "bin", "fabric")), { code: "ENOENT" }, option);
    await assert.rejects(stat(join(prefix, "lib", "fabric-cli")), { code: "ENOENT" }, option);
  }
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

  for (const [options, pattern] of [
    [{ native: false }, new RegExp(`did not install @fabric/${native}`)],
    [{ packageVersions: { [native]: `0.0.0-preview.${other}` } }, new RegExp(`Expected @fabric/${native} version 0\\.0\\.0-preview\\.${sha}, found @fabric/${native} 0\\.0\\.0-preview\\.${other}`)],
  ]) {
    const root = await fixture(t);
    const server = await makeServer(root, { version: `0.0.0-preview.${sha}`, ...options });
    const refused = await runInstall(root, server, ["--preview", sha], { env: { FAKE_PREVIEW_SERVER: server } });
    assert.notEqual(refused.result.status, 0);
    assert.match(refused.result.stderr, pattern);
    await assert.rejects(stat(join(refused.prefix, "bin", "fabric")), { code: "ENOENT" });
    await assert.rejects(stat(join(refused.prefix, "lib", "fabric-cli")), { code: "ENOENT" });
  }
});

// The doctor fails when it would read a build other than the installed package's.
const updateEntry = `if (process.argv[2] === "doctor") {
  if (process.env.UNKERNEL_BUILD_DIR) { console.error("doctor read " + process.env.UNKERNEL_BUILD_DIR); process.exit(1); }
  console.log("doctor ok");
  process.exit(0);
}
await import("./bundle.mjs");
`;

async function updateFixture(t, options = {}) {
  const root = await realpath(await fixture(t));
  const server = await makeServer(root, { bundle: true, ...options });
  const preview = await previewOrigin(t, join(root, "origin"));
  await preview.publish(commit, new Map(packages.map(name => [name, join(server, `fabric-${name}-${version}.tgz`)])), options.signed);
  const { bin, npmLog } = await makeFakeBin(root);
  const prefix = join(root, "prefix");
  const installDir = join(prefix, "lib", "fabric-cli");
  const cli = join(installDir, "app", "node_modules", "@fabric", "cli");
  await mkdir(join(installDir, "runtime", "bin"), { recursive: true });
  await symlink(process.execPath, join(installDir, "runtime", "bin", "node"));
  await symlink("runtime/bin/node", join(installDir, "node"));
  await mkdir(join(cli, "dist", "cli"), { recursive: true });
  await writeFile(join(cli, "package.json"), JSON.stringify({ name: "@fabric/cli", version: "1.0.0" }));
  await copyFile(installer, join(cli, "install.sh"));
  await copyFile(mainModule, join(cli, "dist", "cli", "main.mjs"));
  // A packed CLI carries its remote. The service start check looks only for the manifest.
  await mkdir(join(cli, "remote", "node"), { recursive: true });
  await writeFile(join(cli, "remote", "node", "mf-manifest.json"), "{}");
  const script = await readFile(installer, "utf8");
  const launcher = script.split("<<'LAUNCH'\n")[1].split("\nLAUNCH\n")[0] + "\n";
  await writeFile(join(installDir, "fabric"), launcher, { mode: 0o755 });
  await mkdir(join(prefix, "bin"));
  const command = join(prefix, "bin", "fabric");
  await (options.copiedCommand ? copyFile : link)(join(installDir, "fabric"), command);
  const home = join(root, "home");
  await mkdir(home, { mode: 0o700 });
  await writeFile(join(home, "membership.json"), "enrolled");
  const user = join(root, "user");
  const serviceLog = join(root, "service-manager.log");
  await fakeServiceManager(bin);
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, FABRIC_HOME: home, HOME: user,
    FAKE_NPM_LOG: npmLog, FAKE_SERVICE_LOG: serviceLog, FABRIC_PREVIEW_ORIGIN: preview.origin, ...options.env,
  };
  const fabric = (...args) => spawnSync("sh", ["-c", 'export UPDATE_PID=$$; exec "$@"', "test", command, ...args], { env, encoding: "utf8", cwd: root });
  const update = (args = ["--preview", commit]) => fabric("update", ...args);
  const installedVersion = async () => JSON.parse(await readFile(join(cli, "package.json"), "utf8")).version;
  const npmCalls = () => readArgsLog(npmLog).catch(error => { if (error.code === "ENOENT") return []; throw error; });
  const serviceCalls = () => readFile(serviceLog, "utf8").then(text => text.trim().split("\n"), () => []);
  const layout = serviceLayout({ homeDirectory: user });
  return { root, server, prefix, installDir, cli, command, home, update, fabric, installedVersion, npmCalls, bin, layout, serviceCalls, env };
}

/** systemctl, launchctl and loginctl stand-ins that log their arguments and remember whether the service is loaded. */
async function fakeServiceManager(bin) {
  const loaded = '"$FAKE_SERVICE_LOG.loaded"';
  const script = body => `#!/bin/sh\nprintf '%s %s\\n' "$(basename "$0")" "$*" >> "$FAKE_SERVICE_LOG"\n${body}\nexit 0\n`;
  await writeFile(join(bin, "systemctl"), script(`case "$*" in
  *--property=LoadState*) if [ -e ${loaded} ]; then echo loaded; else echo not-found; fi ;;
  *--property=Version*) echo 256 ;;
  *--property=MainPID*) echo 0 ;;
  *enable*) [ -z "$STOP_BEFORE_START" ] || exit 5; : > ${loaded} ;;
esac`), { mode: 0o755 });
  await writeFile(join(bin, "launchctl"), script(`case "$1" in
  print) [ -e ${loaded} ] || exit 113 ;;
  bootstrap) [ -z "$STOP_BEFORE_START" ] || exit 5; : > ${loaded} ;;
  bootout) rm -f ${loaded} ;;
esac`), { mode: 0o755 });
  await writeFile(join(bin, "loginctl"), script("echo Linger=yes"), { mode: 0o755 });
}

async function writeServiceFiles(layout, record) {
  const definition = layout.platform === "linux" ? layout.unitPath : layout.plistPath;
  await mkdir(dirname(layout.recordPath), { recursive: true });
  await mkdir(dirname(definition), { recursive: true });
  await writeFile(layout.recordPath, JSON.stringify(record), { mode: 0o600 });
  await writeFile(definition, layout.platform === "linux" ? systemdUnit(record, layout.recordPath) : launchdPlist(record, layout.recordPath));
  return definition;
}

async function assertNoStaging(prefix) {
  assert.deepEqual((await readdir(join(prefix, "lib"))).sort(), ["fabric-cli"]);
}

test("update swaps a managed installation in place and can run again from the result", async t => {
  const { prefix, installDir, command, home, update, installedVersion, npmCalls } = await updateFixture(t);
  const before = await stat(command);

  for (const round of [1, 2]) {
    const result = update();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`Updated ${command} to ${commit}\\.`));
    assert.equal(await installedVersion(), version);
    const platform = JSON.parse(await readFile(join(installDir, "app/node_modules/@fabric", native, "package.json")));
    assert.equal(platform.version, version);
    const [after, launcher] = await Promise.all([stat(command), stat(join(installDir, "fabric"))]);
    assert.equal(after.ino, before.ino, `round ${round} keeps the command inode`);
    assert.equal(launcher.ino, before.ino);
    await assertNoStaging(prefix);
  }
  // npm installs only the files checked against the signed checksums, never a URL.
  const calls = await npmCalls();
  assert.equal(calls.filter(arg => arg === "--prefix").length, 2);
  assert.equal(calls.some(arg => arg.includes("://")), false, calls.join("\n"));
  assert.equal(await readFile(join(home, "membership.json"), "utf8"), "enrolled");
});

for (const [label, signed, reason] of [
  ["checksums signed by another workflow ref", { identity: previewSigner.identity.replace("refs/heads/main", "refs/heads/feature") },
    /signed by https:\/\/github\.com\/ScriptedAlchemy\/fabric\/\.github\/workflows\/unkernel\.yml@refs\/heads\/feature through https:\/\/token\.actions\.githubusercontent\.com, not by .*@refs\/heads\/main/],
  ["a modified platform package", { tamper: [native] }, /@fabric\/native-.* does not match its signed SHA-256/],
  ["a package that does not match its signed checksum", { tamper: ["guest"] },
    /@fabric\/guest from http:\/\/127\.0\.0\.1:\d+\/ScriptedAlchemy\/fabric\/@fabric\/guest@a{40} does not match its signed SHA-256/],
  ["a preview without a signature bundle", { bundle: false },
    /Cannot read http:\/\/127\.0\.0\.1:\d+\/ScriptedAlchemy\/fabric\/releases\/download\/preview-a{40}\/SHA256SUMS\.sigstore\.json\. CI publishes signed checksums only for previews it builds on main/],
]) {
  test(`update refuses ${label} before npm and keeps the installation`, async t => {
    const { prefix, command, home, update, npmCalls, installedVersion } = await updateFixture(t, { signed });
    const before = await stat(command);
    const result = update();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, reason);
    assert.deepEqual(await npmCalls(), []);
    assert.equal(await installedVersion(), "1.0.0");
    assert.equal((await stat(command)).ino, before.ino);
    assert.equal(await readFile(join(home, "membership.json"), "utf8"), "enrolled");
    await assertNoStaging(prefix);
  });
}

test("a bad signed package stops outstanding downloads before staging cleanup", async t => {
  const root = await fixture(t);
  const preview = await previewOrigin(t, join(root, "preview"));
  await preview.publish(commit, new Map(packages.map(name => [name, installer])), { tamper: ["guest"] });
  t.mock.property(process, "env", { ...process.env, FABRIC_PREVIEW_ORIGIN: preview.origin });
  const request = globalThis.fetch;
  let settled = false;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (!url.endsWith("/contract@" + commit)) return request(url, options);
    await once(options.signal, "abort");
    await new Promise(resolve => setImmediate(resolve));
    settled = true;
    throw options.signal.reason;
  });
  await assert.rejects(downloadSignedPreview(commit, root, t.signal), /@fabric\/guest .*does not match its signed SHA-256/);
  assert.ok(settled, "a package was still downloading when cleanup began");
});

test("update checks the staged installation, not the caller's checkout build", async t => {
  const checkout = join(tmpdir(), "old-checkout", "dist");
  const { command, update, installedVersion } = await updateFixture(t, { env: { UNKERNEL_BUILD_DIR: checkout } });
  const result = update();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`Updated ${command} to ${commit}\\.`));
  assert.equal(await installedVersion(), version);
});

test("update refuses an invalid commit before npm", async t => {
  const { update, npmCalls, installedVersion } = await updateFixture(t);
  for (const bad of ["a".repeat(39), "a".repeat(41), "g".repeat(40), "main"]) {
    const result = update([`--preview=${bad}`]);
    assert.equal(result.status, 2, bad);
    assert.match(result.stderr, /full 40-character commit SHA/);
  }
  assert.deepEqual(await npmCalls(), []);
  assert.equal(await installedVersion(), "1.0.0");
});

test("a failed package check keeps the previous command", async t => {
  const { prefix, command, update, installedVersion } = await updateFixture(t, { packageVersions: { cli: "9.9.9" } });
  const before = await stat(command);
  const result = update();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Expected @fabric\/cli version 0\.0\.0-preview\.a{40}, found 9\.9\.9/);
  assert.equal(await installedVersion(), "1.0.0");
  assert.equal((await stat(command)).ino, before.ino);
  await assertNoStaging(prefix);
});

test("update refuses a command that is not the installation's launcher before npm", async t => {
  const { prefix, update, npmCalls, installedVersion } = await updateFixture(t, { copiedCommand: true });
  const result = update();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is not the launcher of/);
  assert.deepEqual(await npmCalls(), []);
  assert.equal(await installedVersion(), "1.0.0");
  await assertNoStaging(prefix);
});

test("update leaves another operation's staging and unknown installation files alone", async t => {
  const { prefix, installDir, update, npmCalls } = await updateFixture(t);
  const staging = join(prefix, "lib", ".fabric-update");
  await mkdir(staging);
  await writeFile(join(staging, "owner"), "2147483647");
  assert.match(update().stderr, /interrupted update/);
  assert.equal(await readFile(join(staging, "owner"), "utf8"), "2147483647");
  await writeFile(join(installDir, "other"), "keep");
  assert.match(update().stderr, /Unexpected: other/);
  assert.equal(await readFile(join(installDir, "other"), "utf8"), "keep");
  assert.deepEqual(await npmCalls(), []);
});

test("cancellation of a preview install leaves the command usable", async t => {
  const { bin, prefix, update, installedVersion, command } = await updateFixture(t);
  // The download is still running when the signal arrives. One that ended first would fail the update instead.
  await writeFile(join(bin, "npm"), '#!/bin/sh\nkill -TERM "$UPDATE_PID"\nexec sleep 3600\n');
  const cancelled = update();
  assert.equal(cancelled.status, 143, cancelled.stderr);
  assert.equal(await installedVersion(), "1.0.0");
  assert.equal(spawnSync(command, ["help", "update"]).status, 0);
  await assertNoStaging(prefix);
});

test("update moves an installed service from a private copy to the updated installation without restarting it", async t => {
  const { root, installDir, home, update, layout, serviceCalls } = await updateFixture(t);
  const previous = {
    schema: 1, command: "join", args: ["--name", "beta", "--max-jobs", "2"], home, cwd: root,
    execPath: "/opt/old/node", cli: join(root, "old-copy", "dist", "cli", "main.mjs"), logPath: join(root, "service.log"),
    buildDir: join(root, "old-copy", "dist"),
  };
  const definition = await writeServiceFiles(layout, previous);

  const result = update();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`now runs ${installDir} instead of ${previous.cli}`));
  assert.match(result.stdout, /Run fabric service restart to start the new version. It takes new work at once/);
  const record = JSON.parse(await readFile(layout.recordPath, "utf8"));
  assert.deepEqual(record, {
    schema: 1, command: "join", args: previous.args, home, cwd: root, logPath: previous.logPath,
    execPath: join(installDir, "runtime", "bin", "node"), cli: join(installDir, "app", "node_modules", "@fabric", "cli", "dist", "cli", "main.mjs"),
  });
  assert.equal(await readFile(definition, "utf8"), layout.platform === "linux" ? systemdUnit(record, layout.recordPath) : launchdPlist(record, layout.recordPath));
  const calls = await serviceCalls();
  assert.equal(calls.some(call => /restart|bootout|bootstrap|kickstart/.test(call)), false, calls.join("\n"));
  if (layout.platform === "linux") assert.ok(calls.includes("systemctl --user daemon-reload"), calls.join("\n"));
  assert.equal(await readFile(join(home, "membership.json"), "utf8"), "enrolled");

  const again = update();
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /instead of/);
  assert.match(again.stdout, /fabric service restart/);
  assert.deepEqual(JSON.parse(await readFile(layout.recordPath, "utf8")), record);
});

async function npmSetup(t, signed) {
  const { root, home, cli, env, bin, layout, npmCalls } = await updateFixture(t, { signed });
  await rm(join(home, "membership.json"));
  const global = join(root, "global", "node_modules", "@fabric", "cli");
  await cp(cli, global, { recursive: true });
  await writeFile(join(global, "package.json"), JSON.stringify({ name: "@fabric/cli", version }));
  const init = () => spawnSync(process.execPath, [join(global, "dist/cli/main.mjs"), "init", "--name", "alpha", "--listen", "127.0.0.1:0"], {
    cwd: root, env: { ...env, STOP_BEFORE_START: "1" }, encoding: "utf8",
  });
  return { global, home, init, layout, npmCalls, env, bin };
}

test("init from npm verifies and installs a private runtime, then reuses it if service startup was interrupted", async t => {
  const { global, home, init, layout, npmCalls } = await npmSetup(t);
  const managed = join(home, "service", "lib", "fabric-cli");
  for (const attempt of [1, 2]) {
    const result = init();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /service files were saved/, result.stderr);
    const record = JSON.parse(await readFile(layout.recordPath, "utf8"));
    assert.equal(record.cli, join(managed, "app/node_modules/@fabric/cli/dist/cli/main.mjs"));
    assert.equal(record.execPath, join(managed, "runtime/bin/node"));
    assert.equal((await npmCalls()).filter(arg => arg === "--prefix").length, 1, `attempt ${attempt}`);
    assert.equal(JSON.parse(await readFile(join(global, "package.json"), "utf8")).version, version);
    await rm(layout.recordPath);
    await rm(layout.unitPath ?? layout.plistPath);
  }
  const manifest = join(managed, "app/node_modules/@fabric/cli/package.json");
  const other = JSON.stringify({ name: "@fabric/cli", version: "0.0.0-preview." + "c".repeat(40) });
  await writeFile(manifest, other);
  assert.match(init().stderr, /service installation.*update --preview/);
  assert.equal(await readFile(manifest, "utf8"), other);
  await assert.rejects(stat(layout.recordPath), { code: "ENOENT" });
});

test("npm setup rejects a modified native package before installing a service", async t => {
  const { home, init, layout, npmCalls } = await npmSetup(t, { tamper: [native] });
  const result = init();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /native-.*does not match its signed SHA-256/, result.stderr);
  assert.deepEqual(await npmCalls(), []);
  assert.ok(!(await readdir(home)).some(name => name.startsWith(".service-setup-")));
  await assert.rejects(stat(join(home, "service")), { code: "ENOENT" });
  await assert.rejects(stat(layout.recordPath), { code: "ENOENT" });
});

for (const tamper of [true, false]) {
  test(`add from npm ${tamper ? "rejects a modified release before SSH installation" : "sends the verified release over SSH"}`,
    { skip: unixSocketUnavailable }, async t => {
      const { global, home, env, bin } = await npmSetup(t, tamper ? { tamper: [native] } : {});
      const self = { id: "SHA256:" + "a".repeat(64), url: "https://127.0.0.1:4100" };
      const calls = [];
      await using listener = await listenControl(createServer((req, res) => {
        calls.push(req.url);
        res.end(JSON.stringify({ self, enrollment: { schema: 1, seed: self, fabricName: "demo",
          access: { id: self.id, credential: "x".repeat(43) } } }));
      }), home);
      const sent = join(home, "files");
      await writeFile(join(bin, "ssh"), `#!/bin/sh
case "$*" in
  *"command -v fabric"*) exit 42 ;;
  *) tar -tf - > "$FABRIC_HOME/files"; exit 1 ;;
esac
`, { mode: 0o755 });
      await assert.rejects(promisify(execFile)(process.execPath, [join(global, "dist/cli/main.mjs"), "add", "beta"],
        { env: { ...env, FABRIC_RELEASE_DIR: "" } }), tamper ? /does not match its signed SHA-256/ : /installation on beta failed/);
      assert.deepEqual(calls, ["/"]);
      assert.ok(!(await readdir(home)).some(name => name.startsWith(".peer-setup-")));
      if (tamper) await assert.rejects(stat(sent), { code: "ENOENT" });
      else assert.deepEqual((await readFile(sent, "utf8")).trim().split("\n").sort(),
        ["install.sh", ...packages.map(name => `fabric-${name}-${version}.tgz`)].sort());
    });
}

test("service install from a managed installation records that installation, and restart reloads it", async t => {
  const { root, installDir, home, fabric, layout, serviceCalls } = await updateFixture(t);
  await rm(join(home, "membership.json"));
  const installed = fabric("service", "install", "up", "--name", "alpha", "--listen", "127.0.0.1:0", "--no-announce");
  assert.equal(installed.status, 0, installed.stderr);
  const record = JSON.parse(await readFile(layout.recordPath, "utf8"));
  assert.equal(record.home, home);
  assert.equal(record.execPath, join(installDir, "runtime", "bin", "node"));
  assert.equal(record.cli, join(installDir, "app", "node_modules", "@fabric", "cli", "dist", "cli", "main.mjs"));
  assert.equal(record.buildDir, undefined);

  const restarted = fabric("service", "restart");
  assert.equal(restarted.status, 0, restarted.stderr);
  const calls = await serviceCalls();
  const expected = layout.platform === "linux"
    ? ["systemctl --user daemon-reload", "systemctl --user restart fabric.service"]
    : [`launchctl bootout gui/${process.getuid()} ${layout.plistPath}`, `launchctl bootstrap gui/${process.getuid()} ${layout.plistPath}`];
  assert.deepEqual(calls.slice(-2), expected);

  // A packed CLI that install.sh did not install has nothing for fabric update to replace.
  const loose = join(root, "loose", "cli");
  await mkdir(join(loose, "dist", "cli"), { recursive: true });
  await mkdir(join(loose, "remote", "node"), { recursive: true });
  await writeFile(join(loose, "package.json"), JSON.stringify({ name: "@fabric/cli", version: "1.0.0" }));
  await writeFile(join(loose, "remote", "node", "mf-manifest.json"), "{}");
  await copyFile(mainModule, join(loose, "dist", "cli", "main.mjs"));
  const refused = spawnSync(process.execPath, [join(loose, "dist", "cli", "main.mjs"), "service", "install", "up", "--name", "beta"], {
    env: { ...process.env, HOME: join(root, "other-user"), FABRIC_HOME: join(root, "other-home") }, encoding: "utf8",
  });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /installation made by install\.sh/);
  await assert.rejects(stat(serviceLayout({ homeDirectory: join(root, "other-user") }).recordPath), { code: "ENOENT" });
});
