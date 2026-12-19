import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { MemberStore } from "@fabric/provider/membership-store";
import { nativeSourceDigest } from "../../../scripts/native-image-check.mjs";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { availableForPairing, browseNearby, nearbyHost, pairingProof, verifyPairing } from "../src/setup-discovery.ts";
import { addHost, receivePairing, releaseArchives, setupCommand, setupProvider } from "../src/setup.ts";
import { status } from "../src/status.ts";
import { listenControl } from "../src/control-socket.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";
import { installService, launchdPlist, parseServiceRecord, serviceLayout, systemdUnit } from "../src/service.ts";

const installer = fileURLToPath(new URL("../install.sh", import.meta.url));
const spanAssets = ["fabric-span", "mix-work", "span-stub", "span-start"];
const seed = { id: "SHA256:" + "a".repeat(64), url: "https://127.0.0.1:4100" };
const peer = { id: "SHA256:" + "b".repeat(64), url: "https://127.0.0.1:4101" };
const invite = { fabricName: "demo", seed, code: "x".repeat(43) };
const online = self => ({ origin: self.url, self, enrollment: { seed, fabricName: "demo", access: { id: self.id, credential: "y".repeat(43) } } });
const signal = new AbortController().signal;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "fabric-setup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("initial enrollment finishes before service installation and the service restarts with saved membership", async t => {
  const root = await fixture(t);
  const home = join(root, "state"), layout = serviceLayout({ platform: "linux", homeDirectory: root, uid: 1000 });
  const events = [];
  const deps = {
    home, layout, startProblem: async () => undefined, running: async () => undefined,
    async checkFreshService(paths) { assert.equal(paths, layout); events.push("preflight"); },
    async ready() { events.push("ready"); return online(peer); },
    async enroll(directory, args, offered) {
      assert.equal(directory, home);
      assert.deepEqual(args, ["--name", "beta"]);
      assert.deepEqual(offered, invite);
      await writeFile(join(home, "membership.json"), JSON.stringify({ schema: 1, ...online(peer).enrollment }), { mode: 0o600 });
      events.push("enroll");
    },
    async installService(args, options) {
      assert.deepEqual(args, ["join", "--name", "beta"]);
      assert.equal(options.cwd, home);
      events.push("install");
      return "Installed";
    },
  };
  const run = () => setupProvider("join", ["--name", "beta"], invite, signal, deps);
  assert.match(await run(), /demo is ready/);
  assert.deepEqual(events, ["preflight", "enroll", "install", "ready"]);
  events.length = 0;
  await run();
  assert.deepEqual(events, ["install", "ready"]);
  await assert.rejects(setupProvider("join", [], { ...invite, fabricName: "another" }, signal, deps), /already joined another/);
  await assert.rejects(setupProvider("up", [], undefined, signal, deps), /different enrollment role/);
  deps.running = async () => online(peer);
  events.length = 0;
  assert.match(await run(), /ready/);
  assert.deepEqual(events, []);
});

test("init keeps an existing service or a dangling service path intact and reports matching active enrollment", async t => {
  const root = await fixture(t);
  const home = join(root, "fabric"), layout = serviceLayout({ platform: "darwin", homeDirectory: root, uid: 501 });
  await mkdir(dirname(layout.plistPath), { recursive: true });
  await symlink(join(root, "user-owned"), layout.plistPath);
  const unexpected = async () => { throw new Error("unexpected installation"); };
  const deps = { home, layout, startProblem: unexpected, running: async () => undefined, enroll: unexpected, installService: unexpected, ready: unexpected };
  await assert.rejects(setupProvider("up", [], undefined, signal, deps), /service already exists/);
  await assert.rejects(stat(home), { code: "ENOENT" });
  deps.running = async () => online(seed);
  assert.match(await setupProvider("up", [], undefined, signal, deps), /demo is ready[\s\S]*local only[\s\S]*--listen/);
  await assert.rejects(setupProvider("join", [], { ...invite, fabricName: "other" }, signal, deps), /different setup/);
});

test("an unavailable service manager stops pairing before the invite or any persistent identity change", async t => {
  const root = await fixture(t), home = join(root, "state"), layout = serviceLayout({ homeDirectory: root });
  const unexpected = () => assert.fail("unexpected invitation, output or service write");
  const deps = {
    home, layout, running: async () => undefined, startProblem: async () => undefined,
    checkFreshService: async () => { throw new Error("user session unavailable"); },
    print: unexpected, inputInvite: unexpected, setupProvider: unexpected, installService: unexpected, enroll: unexpected,
  };
  await assert.rejects(receivePairing(seed.id, "0".repeat(64), undefined, [], signal, deps), /user session unavailable/);
  await assert.rejects(stat(home), { code: "ENOENT" });
  await assert.rejects(setupProvider("join", [], invite, signal, deps), /user session unavailable/);
  assert.deepEqual(await readdir(home), []);
});

test("discovery uses the selected IPv4 interfaces and tolerates one unavailable link without hiding conflicting replies", async () => {
  const first = { id: peer.id, url: "https://192.0.2.23" };
  const other = { id: peer.id, url: "https://192.0.2.24" };
  const networks = async () => ["127.0.0.1", "192.0.2.11", "10.1.2.3", "192.0.2.11", "10.2.3.4"];
  const calls = [];
  const found = await browseNearby(networks, async network => {
    calls.push(network);
    if (network === "10.1.2.3") throw new Error("unavailable");
    return network === "10.2.3.4" ? [first, other] : [first];
  });
  assert.deepEqual(calls, ["192.0.2.11", "10.1.2.3", "10.2.3.4"]);
  assert.deepEqual(found, [first, other]);
  assert.throws(() => nearbyHost(peer.id, undefined, found), /Several LAN addresses/);
  await assert.rejects(browseNearby(networks, async () => { throw new Error("blocked"); }), /multicast.*fabric add HOST/);
  await assert.rejects(browseNearby(async () => ["127.0.0.1"], assert.fail), /No IPv4 LAN/);
  await assert.rejects(setupCommand("add", ["--nearby", "bad"], signal, assert.fail), /full SHA256/);
});

test("stopped status distinguishes a fresh home, saved seed, member and incomplete service without creating state", async t => {
  const root = await fixture(t), home = join(root, "state"), layout = serviceLayout({ platform: "linux", homeDirectory: root });
  const message = async () => {
    const result = await status(home, layout);
    assert.equal(result.name, null);
    assert.deepEqual(result.machines, []);
    return result.message;
  };
  assert.match(await message(), /fabric init.*fabric add --available/);
  assert.deepEqual(await readdir(root), []);
  await mkdir(home, { mode: 0o700 });
  await writeFile(join(home, "authority.json"), "{}", { mode: 0o600 });
  assert.match(await message(), /saved fabric.*fabric init/);
  await rm(join(home, "authority.json"));
  await writeFile(join(home, "membership.json"), JSON.stringify({ schema: 1, ...online(peer).enrollment }), { mode: 0o600 });
  assert.match(await message(), /saved membership.*fabric join.*without an invite/);
  await mkdir(dirname(layout.recordPath), { recursive: true });
  const record = { schema: 1, command: "join", home, cwd: root, execPath: process.execPath, cli: "/cli", logPath: layout.logPath, args: [] };
  await writeFile(layout.recordPath, JSON.stringify(record));
  assert.match(await message(), /fabric.service is missing/);
  await mkdir(dirname(layout.unitPath), { recursive: true });
  await writeFile(layout.unitPath, systemdUnit(record, layout.recordPath));
  assert.match(await message(), /fabric service logs[\s\S]*systemctl --user/);
  const other = { ...record, home: join(root, "other") };
  await writeFile(layout.recordPath, JSON.stringify(other));
  await writeFile(layout.unitPath, systemdUnit(other, layout.recordPath));
  assert.match(await message(), /uses FABRIC_HOME .*other/);
  assert.deepEqual(await readdir(home), ["membership.json"]);
});

test("remote add provisions a missing CLI before issuing a guest invitation and never repeats uncertain enrollment", async () => {
  const events = [];
  const deps = {
    async checkSeed() { events.push("seed"); return seed.id; },
    async ssh(host, command) { assert.equal(host, "me@build-host"); assert.ok(!command.includes(invite.code)); events.push("probe"); return 42; },
    async checkRemoteIdentity(host, expected, local) { assert.equal(expected, peer.id); assert.equal(local, seed.id); events.push("identity"); },
    async bootstrap(host, release) { assert.equal(release, "/release kit"); events.push("install"); },
    async invite() { events.push("invite"); return invite; },
    async pairViaSsh(host, name, local, expected, issue) {
      assert.equal(local, seed.id); assert.equal(expected, peer.id); assert.deepEqual(await issue(), invite);
      events.push("join"); throw new Error("not confirmed");
    },
  };
  await assert.rejects(addHost("me@build-host", "peer", "/release kit", signal, peer.id, deps), /not confirmed/);
  assert.deepEqual(events, ["seed", "probe", "identity", "install", "invite", "join"]);
  for (const host of ["-oProxyCommand=echo", "peer;echo", "peer\nwhoami", "u@a b"]) {
    await assert.rejects(addHost(host, undefined, undefined, signal, undefined, deps), /SSH host/);
  }
  await assert.rejects(addHost("me@build-host", "name;echo", undefined, signal, undefined, deps), /name/);
  assert.equal(events.length, 6);
});

async function localRelease(root, options = {}) {
  const release = join(root, "release kit"), directory = join(root, "package");
  const version = options.version ?? "0.0.0";
  await mkdir(release);
  await mkdir(directory);
  for (const name of ["application", "bench", "cli", "client", "contract", "guest", "peer", "provider"]) {
    await writeFile(join(directory, "package.json"), JSON.stringify({ name: "@fabric/" + name, version }));
    if (name === "cli") {
      await mkdir(join(directory, "dist", "cli"), { recursive: true });
      await mkdir(join(directory, "remote", "node"), { recursive: true });
      await mkdir(join(directory, "remote", "span", "linux-arm64"), { recursive: true });
      await writeFile(join(directory, "remote/node/mf-manifest.json"), "{}");
      const artifacts = {};
      for (const name of spanAssets) {
        const file = "linux-arm64/" + name;
        await writeFile(join(directory, "remote/span", file), name);
        artifacts[name] = { file, sha256: createHash("sha256").update(name).digest("hex") };
      }
      await writeFile(join(directory, "remote/span/manifest.json"), JSON.stringify({ "linux-arm64": artifacts }));
      await writeFile(join(directory, "dist", "cli", "main.mjs"), `const args = process.argv.slice(2);
if (args[0] === "install-service") {
  const { installService, serviceLayout } = await import(process.env.FABRIC_TEST_SERVICE_MODULE);
  await installService(["up"], {
    paths: serviceLayout({ platform: "darwin", homeDirectory: process.env.FABRIC_HOME, uid: 501 }),
    fabricHome: process.env.FABRIC_HOME,
    startProblem: async () => undefined,
    run: async (_, [action]) => ({ code: action === "print" ? 113 : 0, stdout: "", stderr: "" }),
  });
}
console.log(JSON.stringify(args));
if (args[0] === "doctor" && process.env.FABRIC_NATIVE_IMAGE_DIR) console.log("native-vm (native) ready via fixture");`);
      if (options.setup) {
        const setup = join(directory, "setup");
        await mkdir(join(setup, "scripts"), { recursive: true });
        await writeFile(join(setup, "scripts", "build-native-vm-image.sh"), options.setupFails
          ? `#!/bin/sh\necho "docker: command not found" >&2\nexit 4\n`
          : `#!/bin/sh
set -eu
if [ -n "\${FABRIC_NATIVE_TEST_LOG:-}" ]; then printf '%s\\n' "$0" >> "$FABRIC_NATIVE_TEST_LOG"; fi
mkdir -p "$NATIVE_VM_IMAGE_DIR"
printf '{"variant":"%s"}\\n' "$1" > "$NATIVE_VM_IMAGE_DIR/manifest.json"
`, { mode: 0o755 });
        await writeFile(join(setup, "scripts", "native-image-check.mjs"), "process.exit(0);\n");
        await writeFile(join(setup, "scripts", "build-native.mjs"), `import { appendFileSync } from "node:fs";
if (process.env.FABRIC_NATIVE_TEST_LOG) appendFileSync(process.env.FABRIC_NATIVE_TEST_LOG, process.argv[1] + "\\n");
`, { mode: 0o755 });
      }
    }
    execFileSync("tar", ["-czf", join(release, `fabric-${name}-${version}.tgz`), "-C", root, "package"]);
    if (name === "cli" && options.setup) await rm(join(directory, "setup"), { recursive: true, force: true });
  }
  return release;
}

test("the installer loads all eight release tarballs offline, forwards arguments and preserves a user's existing command", async t => {
  const root = await fixture(t);
  const release = await localRelease(root), prefix = join(root, "my tools");
  assert.equal((await releaseArchives(release)).length, 8);
  const env = { ...process.env, npm_config_offline: "true", FABRIC_INSTALL_PREFIX: prefix };
  const install = () => spawnSync("sh", [installer, "--release", release], { env, encoding: "utf8" });
  const first = install();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /\["doctor"\]/);
  const bin = join(prefix, "bin", "fabric");
  assert.deepEqual(JSON.parse(execFileSync(bin, ["run", "file with spaces", "--option"], { env, encoding: "utf8" })), ["run", "file with spaces", "--option"]);
  assert.deepEqual((await readdir(join(prefix, "lib/fabric-cli"))).sort(), ["app", "fabric", "node", "release", "runtime"]);
  const before = await readFile(bin);
  assert.equal(install().status, 1);
  assert.deepEqual(await readFile(bin), before);
  await rm(join(release, "fabric-contract-0.0.0.tgz"));
  await assert.rejects(releaseArchives(release), /contract/);
});

test("installer cleanup preserves an owned command published just before TERM and leaves a competing command intact", async t => {
  const root = await fixture(t), release = await localRelease(root), hook = join(root, "publish.cjs");
  await writeFile(hook, `const fs = require("node:fs");
const path = require("node:path");
const link = fs.linkSync;
fs.linkSync = (from, to) => {
  if (to !== path.join(process.env.FABRIC_INSTALL_PREFIX, "bin/fabric")) return link(from, to);
  if (process.env.FABRIC_TEST_COMPETING_COMMAND) fs.writeFileSync(to, "user command", { flag: "wx" });
  link(from, to);
  process.kill(process.ppid, "SIGTERM");
};
`);
  const env = { ...process.env, npm_config_offline: "true",
    NODE_OPTIONS: (process.env.NODE_OPTIONS ?? "") + " --require " + JSON.stringify(hook) };
  const prefix = join(root, "interrupted"), bin = join(prefix, "bin/fabric"), installDir = join(prefix, "lib/fabric-cli");
  const interrupted = spawnSync("sh", [installer, "--release", release], {
    encoding: "utf8", env: { ...env, FABRIC_INSTALL_PREFIX: prefix },
  });
  assert.equal(interrupted.status, 1, interrupted.stderr);
  assert.equal((await stat(bin)).ino, (await stat(join(installDir, "fabric"))).ino);
  const doctorEnv = { ...process.env };
  delete doctorEnv.FABRIC_NATIVE_IMAGE_DIR;
  assert.deepEqual(JSON.parse(execFileSync(bin, ["doctor"], { env: doctorEnv, encoding: "utf8" })), ["doctor"]);
  assert.ok(!(await readdir(installDir)).some(name => name.startsWith(".setup.")));

  const competing = join(root, "competing");
  const refused = spawnSync("sh", [installer, "--release", release], {
    encoding: "utf8", env: { ...env, FABRIC_INSTALL_PREFIX: competing, FABRIC_TEST_COMPETING_COMMAND: "1" },
  });
  assert.equal(refused.status, 1, refused.stderr);
  assert.equal(await readFile(join(competing, "bin/fabric"), "utf8"), "user command");
  await assert.rejects(stat(join(competing, "lib/fabric-cli")), { code: "ENOENT" });
});

test("the installed launcher and recorded service use private Node after the original version disappears", async t => {
  const root = await fixture(t), release = await localRelease(root);
  const versioned = join(root, "node-" + process.version), binDir = join(versioned, "bin");
  const executable = join(binDir, "node"), originalLib = join(dirname(process.execPath), "../lib") + "/";
  await mkdir(binDir, { recursive: true });
  await copyFile(process.execPath, executable);
  for (const library of process.report.getReport().sharedObjects.filter(file => file.startsWith(originalLib))) {
    const local = join(versioned, "lib", library.slice(originalLib.length));
    await mkdir(dirname(local), { recursive: true });
    await copyFile(library, local);
  }
  assert.equal(execFileSync(executable, ["-p", "process.execPath"], { encoding: "utf8" }).trim().endsWith(executable), true);
  const prefix = join(root, "tools"), home = join(root, "home"), bin = join(prefix, "bin/fabric");
  const env = { ...process.env, PATH: binDir + ":" + process.env.PATH, npm_config_offline: "true",
    FABRIC_INSTALL_PREFIX: prefix, FABRIC_HOME: home, FABRIC_TEST_SERVICE_MODULE: new URL("../src/service.ts", import.meta.url).href };
  delete env.FABRIC_NATIVE_IMAGE_DIR;
  const install = spawnSync("sh", [installer, "--release", release], { encoding: "utf8", env });
  assert.equal(install.status, 0, install.stderr);
  execFileSync(bin, ["install-service"], { env });
  const paths = serviceLayout({ platform: "darwin", homeDirectory: home, uid: 501 });
  const { execPath } = parseServiceRecord(JSON.parse(await readFile(paths.recordPath, "utf8")));
  const runtime = join(prefix, "lib/fabric-cli/runtime/bin/node");
  assert.ok(execPath.endsWith(runtime), execPath);
  assert.ok((await readFile(paths.plistPath, "utf8")).includes(execPath));
  await rm(versioned, { recursive: true });
  assert.deepEqual(JSON.parse(execFileSync(bin, ["doctor"], { env, encoding: "utf8" })), ["doctor"]);
  assert.equal(execFileSync(execPath, ["-p", "process.execPath"], { env, encoding: "utf8" }).trim(), execPath);
});

test("mixed release versions are rejected before installation or transfer", async t => {
  const root = await fixture(t), release = await localRelease(root), prefix = join(root, "prefix");
  await rename(join(release, "fabric-peer-0.0.0.tgz"), join(release, "fabric-peer-0.0.1.tgz"));
  await assert.rejects(releaseArchives(release), /same release.*fabric-peer/);
  const result = spawnSync("sh", [installer, "--release", release], {
    env: { ...process.env, npm_config_offline: "true", FABRIC_INSTALL_PREFIX: prefix }, encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /same release.*fabric-peer/);
  await assert.rejects(stat(prefix), { code: "ENOENT" });
});

test("an incompatible host runtime triggers a digest-checked private Node install and removes failed staging", async t => {
  const root = await fixture(t), release = await localRelease(root);
  const tools = join(root, "commands"), prefix = join(root, "prefix"), downloads = join(root, "downloads");
  await Promise.all([mkdir(tools), mkdir(downloads)]);
  const env = { ...process.env, npm_config_offline: "true", FABRIC_INSTALL_PREFIX: prefix, PATH: tools + ":" + process.env.PATH, FABRIC_TEST_DOWNLOADS: downloads };
  await writeFile(join(tools, "node"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await writeFile(join(tools, "curl"), '#!/bin/sh\nwhile [ "$1" != "-o" ]; do src=$1; shift; done\ncp "$FABRIC_TEST_DOWNLOADS/${src##*/}" "$2"\n', { mode: 0o755 });
  const os = process.platform === "darwin" ? "darwin" : "linux";
  const name = "node-v26.12.1-" + os + "-" + process.arch;
  await mkdir(join(root, name, "bin"), { recursive: true });
  await symlink(process.execPath, join(root, name, "bin/node"));
  const npm = execFileSync("sh", ["-c", "command -v npm"], { encoding: "utf8" }).trim();
  await symlink(npm, join(root, name, "bin/npm"));
  const archive = name + ".tar.gz";
  execFileSync("tar", ["-czf", join(downloads, archive), "-C", root, name]);
  const digest = createHash("sha256").update(await readFile(join(downloads, archive))).digest("hex");
  await writeFile(join(downloads, "SHASUMS256.txt"), "0".repeat(64) + "  " + archive + "\n");
  const install = () => spawnSync("sh", [installer, "--release", release], { env, encoding: "utf8" });
  const bad = install();
  assert.match(bad.stderr, /SHA-256 mismatch/);
  await assert.rejects(stat(join(prefix, "lib/fabric-cli")), { code: "ENOENT" });
  await writeFile(join(downloads, "SHASUMS256.txt"), digest + "  " + archive + "\n");
  const good = install();
  assert.equal(good.status, 0, good.stderr);
  assert.deepEqual((await readdir(join(prefix, "lib/fabric-cli"))).sort(), ["app", "fabric", "node", "release", "runtime"]);
});

test("init persists the selected native runtime paths in both service managers", () => {
  const record = parseServiceRecord({ schema: 1, command: "up", args: [], home: "/private/fabric", cwd: "/app",
    execPath: "/usr/bin/node", cli: "/tools/fabric", logPath: "/tmp/log", nativeImageDir: "/images/native & vm", buildDir: "/dist 100%" });
  assert.equal(record.nativeImageDir, "/images/native & vm");
  assert.match(systemdUnit(record, "/record"), /Environment="FABRIC_NATIVE_IMAGE_DIR=\/images\/native & vm"/);
  assert.match(systemdUnit(record, "/record"), /Environment="UNKERNEL_BUILD_DIR=\/dist 100%%"/);
  assert.match(launchdPlist(record, "/record"), /FABRIC_NATIVE_IMAGE_DIR<\/key>\n +<string>\/images\/native &amp; vm/);
});

test("add streams a local release through SSH, withdraws staging and enrolls using guest scope", { skip: unixSocketUnavailable }, async t => {
  const root = await fixture(t), release = await localRelease(root), prefix = join(root, "peer tools");
  const home = join(root, "seed");
  await mkdir(home, { mode: 0o700 });
  const requests = [];
  const authorityPath = join(home, "authority.json");
  const authority = await MemberStore.open(authorityPath, seed.id, "demo");
  let issued;
  const server = createServer(async (req, res) => {
    requests.push(req.url);
    if (req.url === "/") {
      const provider = online(seed);
      res.end(JSON.stringify({ self: seed, enrollment: { schema: 1, ...provider.enrollment } }));
    } else if (req.url === "/invite") {
      let text = "";
      for await (const chunk of req) text += chunk;
      assert.deepEqual(JSON.parse(text), { scopes: ["guest-jobs"] });
      issued = { ...invite, code: await authority.invite(["guest-jobs"]) };
      res.end(JSON.stringify({ schema: 1, ...issued }));
    } else { res.writeHead(404); res.end(); }
  });
  await using listener = await listenControl(server, home);
  const scratch = join(root, "scratch");
  await mkdir(scratch);
  const trace = join(root, "ssh.log"), received = join(root, "received");
  const peerProgram = join(root, "peer.mjs");
  const chosen = (await providerIdentity(join(root, "peer"))).id;
  await writeFile(peerProgram, `import { writeFileSync } from "node:fs";
import { inputInvite, receivePairing } from ${JSON.stringify(new URL("../src/setup.ts", import.meta.url).href)};
import { providerIdentity } from ${JSON.stringify(new URL("../../provider/src/provider-identity.ts", import.meta.url).href)};
import { MemberStore } from ${JSON.stringify(new URL("../../provider/src/membership-store.ts", import.meta.url).href)};
import { serviceLayout } from ${JSON.stringify(new URL("../src/service.ts", import.meta.url).href)};
const [, seedId, nonce] = /--receive-from (\\S+) --challenge (\\S+)/.exec(process.argv[2]);
const expected = /--expect-id (\\S+)/.exec(process.argv[2])?.[1];
await receivePairing(seedId, process.env.FABRIC_TEST_BAD_PROOF ? "0".repeat(64) : nonce, expected, [], new AbortController().signal, {
  home: process.env.FABRIC_TEST_PEER, layout: serviceLayout({homeDirectory: process.env.FABRIC_TEST_PEER}),
  running: async () => undefined, print: console.log,
  inputInvite,
  setupProvider: async (_join, _args, invite) => {
    const authority = await MemberStore.open(process.env.FABRIC_TEST_AUTHORITY, seedId, "demo");
    const { id } = await providerIdentity(process.env.FABRIC_TEST_PEER);
    await authority.join(invite.code, invite.fabricName, { id, name: "beta", url: "https://192.0.2.23" });
    writeFileSync(process.env.FABRIC_TEST_RECEIVED, JSON.stringify(invite)); return "ready";
  }
});`);
  await writeFile(join(root, "ssh"), `#!/bin/sh
set -eu
[ "$1" = "-T" ] && [ "$3" = BatchMode=yes ] && [ "$5" = StrictHostKeyChecking=yes ] && [ "$7" = ForwardAgent=no ] && [ "$8" = "--" ] && [ "$9" = "user@192.0.2.23" ] || exit 2
remote="\${10}"
echo "$remote" >> "$FABRIC_TEST_TRACE"
case "$remote" in
  *"command -v fabric"*) if [ -f "$FABRIC_INSTALL_PREFIX/bin/fabric" ]; then exit 0; else exit 42; fi ;;
  *"openssl x509"*) FABRIC_HOME="$FABRIC_TEST_PEER" exec sh -c "$remote" ;;
  *"exec fabric add"*) exec "$FABRIC_TEST_NODE" "$FABRIC_TEST_PEER_PROGRAM" "$remote" ;;
  *) exec sh -c "$remote" ;;
esac
`, { mode: 0o755 });
  const env = { ...process.env, PATH: root + ":" + process.env.PATH, npm_config_offline: "true",
    FABRIC_TEST_AUTHORITY: authorityPath, FABRIC_TEST_NODE: process.execPath, FABRIC_TEST_PEER_PROGRAM: peerProgram, FABRIC_TEST_PEER: join(root, "peer"),
    TMPDIR: scratch, FABRIC_HOME: home, FABRIC_TEST_TRACE: trace, FABRIC_TEST_RECEIVED: received, FABRIC_INSTALL_PREFIX: prefix };
  const module = new URL("../src/setup.ts", import.meta.url).href;
  const invoke = `import { setupCommand } from ${JSON.stringify(module)};
    const id = process.argv[1];
    await setupCommand("add", ["--nearby", id, "--user", "user", ...process.argv.slice(2)], new AbortController().signal,
      async () => [{id, url:"https://192.0.2.23"}]);`;
  const call = (id, options = env) => promisify(execFile)(process.execPath,
    ["--input-type=module", "-e", invoke, id, "--name", "beta", "--release", release], { env: options });
  await assert.rejects(call(peer.id), /did not prove ownership/);
  assert.deepEqual(requests, ["/"]);
  await assert.rejects(stat(join(prefix, "bin/fabric")), { code: "ENOENT" });
  requests.length = 0;
  await call(chosen);
  assert.deepEqual(requests, ["/", "/invite"]);
  assert.deepEqual(JSON.parse(await readFile(received, "utf8")), issued);
  const commands = await readFile(trace, "utf8");
  assert.ok(!commands.includes(issued.code));
  assert.match(commands, /--name beta/);
  assert.deepEqual(await readdir(scratch), []);
  assert.equal((await stat(join(prefix, "bin/fabric"))).isFile(), true);
  requests.length = 0;
  await rm(received);
  await assert.rejects(call(chosen, { ...env, FABRIC_TEST_BAD_PROOF: "1" }), /did not prove ownership/);
  assert.deepEqual(requests, ["/"]);
  await assert.rejects(stat(received), { code: "ENOENT" });
  requests.length = 0;
  const saved = await readFile(authorityPath);
  await assert.rejects(call(chosen), /already enrolled.*restore its saved enrollment/);
  assert.deepEqual(requests, ["/"]);
  assert.deepEqual(await readFile(authorityPath), saved);
  await assert.rejects(stat(received), { code: "ENOENT" });
});

test("native installation verifies the image, builds the host helper and preserves packaged Span", { skip: process.platform === "darwin" && process.arch !== "arm64" }, async t => {
  const root = await fixture(t), release = await localRelease(root), prefix = join(root, "native tools"), checkout = join(root, "source");
  await mkdir(join(checkout, "scripts"), { recursive: true });
  for (const file of ["build-native.mjs", "native-image-check.mjs"]) {
    await copyFile(new URL("../../../scripts/" + file, import.meta.url), join(checkout, "scripts", file));
  }
  await writeFile(join(checkout, "scripts/build-span.mjs"), 'throw new Error("must use the published Span assets");');
  await writeFile(join(checkout, "scripts/build-native-vm-image.sh"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  let variant = process.arch === "x64" ? "x86_64" : "arm64";
  if (process.platform === "linux" && process.arch === "arm64" && execFileSync("getconf", ["PAGESIZE"], { encoding: "utf8" }).trim() === "65536") variant = "arm64-64k";
  const image = join(checkout, "build", "native-vm", variant);
  await mkdir(image, { recursive: true });
  const recipe = join(checkout, "native/vm-image");
  const architecture = variant === "x86_64" ? "amd64" : "arm64";
  const sources = {};
  const patch = "patches/file.patch";
  const inputs = ["Dockerfile", "agent/main.go", "agent/go.mod", "archive.go", "kernel.config", "kernel." + architecture + ".config", patch];
  if (variant === "arm64-64k") inputs.push("kernel.arm64-64k.config");
  for (const file of inputs) {
    const path = join(recipe, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file);
    sources[file] = createHash("sha256").update(file).digest("hex");
  }
  await writeFile(join(image, "manifest.json"), JSON.stringify({ architecture, pageSize: variant === "arm64-64k" ? 65536 : 4096, sources }));
  const tools = join(root, "tools");
  await mkdir(tools);
  await mkdir(join(checkout, "native/vz/network"), { recursive: true });
  await writeFile(join(checkout, "native/vz/network/go.mod"), "module fixture\n");
  await writeFile(join(tools, "go"), `#!/bin/sh
set -eu
test "$CGO_ENABLED:$GOOS:$GOARCH" = 1:darwin:arm64
test "$GOPROXY" = off
grep -qx "module fixture" go.mod
for flag in build -buildmode=c-archive -mod=readonly -trimpath; do
  case " $* " in *" $flag "*) ;; *) exit 2 ;; esac
done
while [ "$1" != -o ]; do shift; done
echo archive > "$2"
echo header > "\${2%.a}.h"
`, { mode: 0o700 });
  await writeFile(join(tools, "xcrun"), `#!/bin/sh
set -eu
test "$1" = swiftc
while [ "$1" != -import-objc-header ]; do shift; done
grep -qx header "$2"
grep -qx archive "$3"
test "$4" = -o
echo compiled > "$5"
`, { mode: 0o700 });
  await writeFile(join(tools, "codesign"), "#!/bin/sh\nset -eu\ncase \"$1\" in\n--force) echo signed >> \"$6\" ;;\n--verify) grep -qx signed \"$3\" ;;\n*) exit 2 ;;\nesac\n", { mode: 0o700 });
  const env = { ...process.env, npm_config_offline: "true", FABRIC_INSTALL_PREFIX: prefix, PATH: tools + ":" + process.env.PATH,
    GO: join(tools, "go") };
  delete env.FABRIC_NATIVE_IMAGE_DIR;
  const install = spawnSync("sh", [installer, "--native-from", checkout, "--release", release], { encoding: "utf8", env });
  assert.equal(install.status, 0, install.stderr);
  assert.match(execFileSync(join(prefix, "bin/fabric"), ["doctor"], { env, encoding: "utf8" }), /native-vm \(native\) ready via fixture/);
  assert.equal(await readlink(join(prefix, "lib/fabric-cli/native-vm")), image);
  const remote = join(prefix, "lib/fabric-cli/app/node_modules/@fabric/cli/remote");
  const spanManifest = await readFile(join(remote, "span/manifest.json"));
  assert.deepEqual(spanManifest, await readFile(join(root, "package/remote/span/manifest.json")));
  const assets = JSON.parse(spanManifest)["linux-arm64"];
  for (const name of spanAssets) {
    const { file, sha256 } = assets[name];
    assert.equal(createHash("sha256").update(await readFile(join(remote, "span", file))).digest("hex"), sha256);
  }
  if (process.platform === "darwin") {
    const manifest = JSON.parse(await readFile(join(remote, "node/native/manifest.json"), "utf8"));
    const helper = await readFile(join(remote, "node/native/darwin-arm64/unkernel-vz"), "utf8");
    assert.equal(helper, "compiled\nsigned\n");
    assert.deepEqual(manifest, { "darwin-arm64": { "unkernel-vz": {
      file: "unkernel-vz", sha256: createHash("sha256").update(helper).digest("hex"), source: nativeSourceDigest(join(checkout, "native/vz")),
    } } });
    const scratch = join(root, "native scratch");
    await mkdir(scratch);
    await writeFile(join(tools, "xcrun"), "#!/bin/sh\nexit 3\n");
    const failed = spawnSync(process.execPath, [join(checkout, "scripts/build-native.mjs"), "--vz-only", remote],
      { encoding: "utf8", env: { ...env, TMPDIR: scratch } });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /xcrun swiftc/);
    assert.deepEqual(await readdir(scratch), []);
    assert.deepEqual(JSON.parse(await readFile(join(remote, "node/native/manifest.json"), "utf8")), manifest);
  }

  await writeFile(join(recipe, patch), "changed patch");
  const stalePrefix = join(root, "stale tools");
  const stale = spawnSync("sh", [installer, "--native-from", checkout, "--release", release], {
    encoding: "utf8", env: { ...env, FABRIC_INSTALL_PREFIX: stalePrefix },
  });
  assert.equal(stale.status, 1, stale.stderr);
  assert.match(stale.stderr, /Stale native VM image.*patches\/file\.patch changed/);
  await assert.rejects(stat(join(stalePrefix, "bin/fabric")), { code: "ENOENT" });
  await assert.rejects(stat(join(stalePrefix, "lib/fabric-cli")), { code: "ENOENT" });
  assert.equal(await readFile(join(recipe, patch), "utf8"), "changed patch");
});

test("native installation builds from the installed package setup tree without a source checkout", async t => {
  const root = await fixture(t), release = await localRelease(root, { setup: true }), prefix = join(root, "native package tools");
  const log = join(root, "native.log");
  const env = { ...process.env, npm_config_offline: "true", FABRIC_INSTALL_PREFIX: prefix, FABRIC_NATIVE_TEST_LOG: log };
  delete env.FABRIC_NATIVE_IMAGE_DIR;
  const install = spawnSync("sh", [installer, "--native", "--release", release], { encoding: "utf8", env });
  assert.equal(install.status, 0, install.stderr);
  assert.match(install.stdout, /native-vm \(native\) ready via fixture/);
  let variant = process.arch === "x64" ? "x86_64" : "arm64";
  if (process.platform === "linux" && process.arch === "arm64" && execFileSync("getconf", ["PAGESIZE"], { encoding: "utf8" }).trim() === "65536") variant = "arm64-64k";
  const installDir = join(prefix, "lib/fabric-cli");
  assert.equal(JSON.parse(await readFile(join(installDir, "native-vm", "manifest.json"), "utf8")).variant, variant);
  const setup = join(installDir, "app/node_modules/@fabric/cli/setup");
  const calls = await readFile(log, "utf8");
  assert.ok(calls.includes(join(setup, "scripts", "build-native-vm-image.sh")), calls);
  if (process.platform === "darwin") assert.ok(calls.includes(join(setup, "scripts", "build-native.mjs")), calls);
  assert.match(execFileSync(join(prefix, "bin/fabric"), ["doctor"], { env, encoding: "utf8" }), /native-vm \(native\) ready via fixture/);
});

test("explicit native installation fails clearly without a setup tree or host prerequisites", async t => {
  const root = await fixture(t), release = await localRelease(root), prefix = join(root, "missing tools");
  const env = { ...process.env, npm_config_offline: "true", FABRIC_INSTALL_PREFIX: prefix };
  delete env.FABRIC_NATIVE_IMAGE_DIR;
  const missing = spawnSync("sh", [installer, "--native", "--release", release], { encoding: "utf8", env });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no native setup tree/);
  await assert.rejects(stat(join(prefix, "bin/fabric")), { code: "ENOENT" });
  await assert.rejects(stat(join(prefix, "lib/fabric-cli")), { code: "ENOENT" });

  const root2 = await fixture(t), failingRelease = await localRelease(root2, { setup: true, setupFails: true }), failingPrefix = join(root2, "failing tools");
  const failing = spawnSync("sh", [installer, "--native", "--release", failingRelease], {
    encoding: "utf8", env: { ...env, FABRIC_INSTALL_PREFIX: failingPrefix },
  });
  assert.equal(failing.status, 1);
  assert.match(failing.stderr, /native VM image could not be built[\s\S]*host prerequisites/);
  await assert.rejects(stat(join(failingPrefix, "bin/fabric")), { code: "ENOENT" });
  await assert.rejects(stat(join(failingPrefix, "lib/fabric-cli")), { code: "ENOENT" });
});

test("a fresh installation refuses a loaded service and preserves a service file created concurrently", async t => {
  const root = await fixture(t), paths = serviceLayout({ platform: "darwin", homeDirectory: root, uid: 501 });
  let running = true;
  const calls = [];
  const deps = {
    fresh: true, paths, cwd: root, fabricHome: root, startProblem: async () => undefined,
    run: async (file, args) => {
      calls.push([file, ...args]);
      assert.equal(file, "launchctl");
      if (args[0] === "print" && !running) {
        await mkdir(dirname(paths.plistPath), { recursive: true });
        await writeFile(paths.plistPath, "another installation");
        return { code: 113, stdout: "", stderr: "Unknown service" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  await assert.rejects(installService(["up"], deps), /already exists/);
  await assert.rejects(stat(paths.recordPath), { code: "ENOENT" });
  running = false;
  await assert.rejects(installService(["up"], deps), { code: "EEXIST" });
  assert.equal(await readFile(paths.plistPath, "utf8"), "another installation");
  await assert.rejects(stat(paths.recordPath), { code: "ENOENT" });
  assert.deepEqual(await readdir(dirname(paths.recordPath)), []);
  assert.deepEqual(await readdir(dirname(paths.plistPath)), ["fabric.plist"]);
  assert.deepEqual(calls.map(([name, operation]) => operation), ["print-disabled", "print", "print-disabled", "print"]);
});

test("nearby selects a unique unicast IP and accepts only a proof from the displayed provider for this request and seed", async t => {
  const home = await fixture(t);
  const identity = await providerIdentity(home), nonce = "1".repeat(64);
  const found = [{ id: identity.id, url: "https://192.0.2.19:443" }];
  assert.equal(nearbyHost(identity.id, "dev", found), "dev@192.0.2.19");
  assert.throws(() => nearbyHost(identity.id, "u;echo", found), /account name/);
  assert.throws(() => nearbyHost(identity.id, undefined, [...found, { id: identity.id, url: "https://192.0.2.55" }]), /Several LAN addresses/);
  for (const addr of ["https://host.example", "https://127.0.0.1", "https://239.1.2.3", "https://0.0.0.0"]) {
    assert.throws(() => nearbyHost(identity.id, undefined, [{ id: identity.id, url: addr }]), /No nearby provider/);
  }
  const proof = pairingProof("READY", nonce, seed.id, identity);
  assert.equal(verifyPairing(proof, nonce, seed.id, identity.id).state, "READY");
  for (const [line, challenge, seedId, expected] of [
    [proof, nonce, seed.id, peer.id], [proof, "0".repeat(64), seed.id, identity.id], [proof, nonce, peer.id, identity.id],
    [proof.replace("READY", "MEMBER"), nonce, seed.id, identity.id],
  ]) assert.throws(() => verifyPairing(line, challenge, seedId, expected), /did not prove/);
});

test("receiving the pairing challenge keeps a foreign fabric and confirms an existing member without reading an invite", async t => {
  const home = await fixture(t), layout = serviceLayout({ homeDirectory: home });
  const { id } = await providerIdentity(home), nonce = "2".repeat(64), output = [];
  const unexpected = async () => { throw new Error("unexpected invitation or service change"); };
  const deps = { home, layout, print: line => output.push(line), running: async () => online({ ...peer, id }), setupProvider: unexpected, inputInvite: unexpected };
  await assert.rejects(receivePairing(peer.id, nonce, id, [], signal, deps), /another fabric/);
  await assert.rejects(receivePairing(seed.id, nonce, peer.id, [], signal, deps), /does not own/);
  assert.deepEqual(output, []);
  await receivePairing(seed.id, nonce, id, [], signal, deps);
  assert.equal(verifyPairing(output[0], nonce, seed.id, id).state, "MEMBER");
});

test("a fresh machine advertises its stable identity until enrollment or cancellation", async t => {
  const root = await fixture(t), home = join(root, "state"), layout = serviceLayout({ homeDirectory: root });
  const advertised = [], first = Promise.withResolvers(), second = Promise.withResolvers();
  let stopped = 0;
  const deps = { home, layout, address: async () => "192.0.2.23",
    announce: async (peer, network) => { assert.equal(network, "192.0.2.23"); advertised.push(peer); return () => { stopped++; }; },
    print: line => first.resolve(line) };
  const abort = new AbortController();
  const firstRun = availableForPairing(abort.signal, deps);
  const hint = await first.promise;
  const { id } = await providerIdentity(home);
  assert.ok(hint.includes("fabric add --nearby " + id));
  abort.abort(new Error("stop"));
  await assert.rejects(firstRun, /abort|stop/i);
  assert.equal(stopped, 1);
  const next = availableForPairing(signal, { ...deps, print: line => second.resolve(line) });
  await second.promise;
  await writeFile(join(home, "membership.json"), JSON.stringify({ schema: 1, ...online(peer).enrollment }), { mode: 0o600 });
  await next;
  assert.deepEqual(advertised, Array(2).fill({ id, url: "https://192.0.2.23" }));
  assert.equal(stopped, 2);
  await assert.rejects(availableForPairing(signal, deps), /already has Fabric enrollment/);
});
