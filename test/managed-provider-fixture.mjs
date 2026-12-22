// A seed run from the checkout and a member installed by install.sh that runs as a Fabric service under a stand-in
// service manager. Releases come from a stand-in npm that serves locally packed tarballs per commit, which a loopback
// origin also publishes with checksums a test Sigstore signs.
import { execFile, spawn, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildDir, mainModule as bin } from "../packages/cli/src/build-dir.ts";
import { launchdPlist, serviceLayout, systemdUnit } from "../packages/cli/src/service.ts";
import { previewOrigin } from "../packages/cli/test/support/sigstore-preview.mjs";
import { publishedNames, published as packages, nativePlatforms } from "../scripts/package-scope.mjs";
import { publishedManifest } from "../scripts/pack.mjs";

const run = promisify(execFile);
const installer = fileURLToPath(new URL("../packages/cli/install.sh", import.meta.url));
const manager = fileURLToPath(new URL("./fixtures/fake-service-manager.mjs", import.meta.url));
export const previewVersion = sha => `0.0.0-preview.${sha}`;

/** `crashes` fails the provider build "at start", "after listening" on the sockets, before it reports that it serves, or "after serving" for a while. */
function stub(broken, crashes) {
  const crash = crashes === "at start" ? 'if (process.argv[2] === "join") process.exit(3);\n'
    : crashes === "after serving" ? 'if (process.argv[2] === "join") { const { send } = process; process.send = (message, ...rest) => { if (message.type === "serving") setTimeout(() => process.exit(5), 1500); return send.call(process, message, ...rest); }; }\n'
    : crashes ? 'if (process.argv[2] === "join") { const { send } = process; process.send = (message, ...rest) => message.type === "serving" ? process.exit(4) : send.call(process, message, ...rest); }\n' : "";
  return `if (process.argv[2] === "doctor") { console.log("doctor ok"); process.exit(0); }
${crash}${broken ? 'if (process.argv[2] === "run") { console.error("broken release"); process.exit(1); }\n' : ""}await import("./bundle.mjs");
`;
}

const npm = `#!/bin/sh
set -eu
prefix=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --prefix) prefix=$2; shift 2 ;;
    --) shift; break ;;
    *) shift ;;
  esac
done
if [ "$#" -eq 0 ]; then
  # install.sh --release names the checked tarballs in package.json.
  for archive in $(node -e 'for (const spec of Object.values(require(process.argv[1]).dependencies)) console.log(spec.slice(5))' "$prefix/package.json"); do
    name=$(tar -xOf "$archive" package/package.json | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>process.stdout.write(JSON.parse(d).name.slice(8)))')
    mkdir -p "$prefix/node_modules/@fabric/$name"
    tar -xzf "$archive" -C "$prefix/node_modules/@fabric/$name" --strip-components=1
  done
fi
for url in "$@"; do
  release="$FAKE_PREVIEW_ROOT/\${url##*@}"
  [ -d "$release" ] || { echo "no release for $url" >&2; exit 1; }
  for archive in "$release"/fabric-*.tgz; do
    name=$(tar -xOf "$archive" package/package.json | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>process.stdout.write(JSON.parse(d).name.slice(8)))')
    mkdir -p "$prefix/node_modules/@fabric/$name"
    tar -xzf "$archive" -C "$prefix/node_modules/@fabric/$name" --strip-components=1
  done
done
`;

/** Starts a checkout provider and resolves with its name, ID and URL once it serves its enrollment. */
export function startProvider(args, env) {
  const child = spawn(process.execPath, [bin, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-8192); });
  const exited = new Promise(resolve => child.once("close", resolve));
  const ready = (async () => {
    for (;;) {
      const match = /^Fabric \S+ provider (\S+) (SHA256:[a-f0-9]{64}) at (https:\/\/\S+)/m.exec(stdout);
      if (match) return { name: match[1], id: match[2], url: match[3] };
      if (child.exitCode !== null || child.signalCode !== null) break;
      await delay(50);
    }
    throw new Error(`provider did not start, exit ${child.exitCode ?? child.signalCode}\n${stderr}\n${stdout}`);
  })();
  return { ready, async stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try { await exited; } finally { clearTimeout(timer); }
  } };
}

export async function managedProviderFixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "fabric-fleet-update-")));
  const releases = join(root, "releases");
  const fakeBin = join(root, "bin");
  const state = join(root, "service");
  const user = join(root, "user");
  const seedHome = join(root, "seed");
  const memberHome = join(root, "member");
  const prefix = join(root, "prefix");
  await Promise.all([releases, fakeBin, state, user].map(path => mkdir(path, { recursive: true })));
  const layout = serviceLayout({ homeDirectory: user });
  const origin = await previewOrigin(t, join(root, "origin"));
  await writeFile(join(fakeBin, "npm"), npm, { mode: 0o755 });
  for (const tool of ["systemctl", "launchctl", "systemd-run"]) {
    await writeFile(join(fakeBin, tool), `#!/bin/sh\nexec "${process.execPath}" "${manager}" ${tool} "$@"\n`, { mode: 0o755 });
  }
  const env = {
    ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, HOME: user, FAKE_PREVIEW_ROOT: releases, FABRIC_PREVIEW_ORIGIN: origin.origin,
    FAKE_SERVICE_STATE: state, FAKE_SERVICE_RECORD: layout.recordPath,
  };
  delete env.FABRIC_INSTALL_PREFIX;
  delete env.FABRIC_NATIVE_IMAGE_DIR;
  const seedEnv = { ...env, FABRIC_HOME: seedHome };
  const running = [];
  t.after(async () => {
    if (t.signal.aborted) {
      // The test timed out. Say what the service, the update helper and their processes were doing.
      for (const file of [join(state, "provider.log"), join(state, "helper.log"), join(state, "calls.log"), join(memberHome, "update.json"), layout.recordPath]) {
        console.error(`--- ${file}\n${await readFile(file, "utf8").catch(error => error.message)}`);
      }
      console.error(spawnSync("ps", ["-ww", "-eo", "pid,ppid,stat,etime,wchan:24,args"], { encoding: "utf8" }).stdout
        .split("\n").filter(line => line.includes(root)).join("\n"));
    }
    spawnSync(process.execPath, [manager, "stop"], { env });
    for (const provider of running.reverse()) await provider.stop();
    await rm(root, { recursive: true, force: true });
  });

  async function release(sha, { packageVersions = {}, broken = false, crashes, signed } = {}) {
    const directory = join(releases, sha);
    await mkdir(directory, { recursive: true });
    for (const key of Object.keys(nativePlatforms)) {
      const native = join(root, "source", sha, "native", "package");
      await mkdir(native, { recursive: true });
      await writeFile(join(native, "package.json"), JSON.stringify({ name: `@fabric/native-${key}`, version: previewVersion(sha) }));
      await run("tar", ["-czf", join(directory, `fabric-native-${key}-${previewVersion(sha)}.tgz`), "-C", dirname(native), "package"]);
    }
    for (const name of packages) {
      const source = join(root, "source", sha, name, "package");
      await mkdir(source, { recursive: true });
      const checkout = fileURLToPath(new URL(`../packages/${name}/`, import.meta.url));
      const manifest = publishedManifest(JSON.parse(await readFile(join(checkout, "package.json"), "utf8")));
      await writeFile(join(source, "package.json"), JSON.stringify({ ...manifest, version: packageVersions[name] ?? previewVersion(sha) }));
      // The modules stay in the checkout, where their own imports resolve.
      if (name !== "cli") await symlink(join(checkout, "dist"), join(source, "dist"));
      else {
        await mkdir(join(source, "dist", "cli"), { recursive: true });
        await copyFile(installer, join(source, "install.sh"));
        await writeFile(join(source, "dist", "cli", "main.mjs"), stub(broken, crashes));
        await copyFile(bin, join(source, "dist", "cli", "bundle.mjs"));
        await symlink(buildDir, join(source, "remote"));
      }
      await mkdir(directory, { recursive: true });
      await run("tar", ["-czf", join(directory, `fabric-${name}-${previewVersion(sha)}.tgz`), "-C", dirname(source), "package"]);
    }
    await origin.publish(sha, new Map(publishedNames.map(pkg => pkg.slice("@fabric/".length)).map(name => [name, join(directory, `fabric-${name}-${previewVersion(sha)}.tgz`)])), signed);
  }

  const seed = startProvider(["up", "--fabric-name", "updates", "--name", "seed", "--listen", "127.0.0.1:0", "--no-announce"], seedEnv);
  running.push(seed);
  await seed.ready;

  /** Installs `sha` with install.sh and starts the member as the Fabric service of its own home. */
  async function installMember(sha) {
    await release(sha);
    const installed = spawnSync("sh", [installer, "--preview", sha], { env: { ...env, FABRIC_INSTALL_PREFIX: prefix }, encoding: "utf8" });
    if (installed.status !== 0) throw new Error(`install.sh failed\n${installed.stderr}`);
    const invite = join(root, "member.invite");
    await run(process.execPath, [bin, "invite", "--out", invite], { env: seedEnv });
    const installDir = join(prefix, "lib", "fabric-cli");
    const record = {
      schema: 1, command: "join", args: ["--invite-file", invite, "--name", "member", "--listen", "127.0.0.1:0", "--no-announce"],
      home: memberHome, cwd: root, logPath: join(state, "provider.log"),
      execPath: join(installDir, "runtime", "bin", "node"), cli: join(installDir, "app", "node_modules", "@fabric", "cli", "dist", "cli", "main.mjs"),
    };
    await writeService(record);
    spawnSync(process.execPath, [manager, "start"], { env });
    await memberVersion(previewVersion(sha));
    return { installDir, launcher: join(prefix, "bin", "fabric"), record };
  }

  async function writeService(record) {
    const definition = layout.platform === "linux" ? layout.unitPath : layout.plistPath;
    await mkdir(dirname(layout.recordPath), { recursive: true });
    await mkdir(dirname(definition), { recursive: true });
    await writeFile(layout.recordPath, JSON.stringify(record, null, 2), { mode: 0o600 });
    await writeFile(definition, layout.platform === "linux" ? systemdUnit(record, layout.recordPath) : launchdPlist(record, layout.recordPath));
  }

  /** Waits until the seed sees the member ready with `version`. */
  async function memberVersion(version) {
    let last = "";
    // The test's own timeout ends this wait. Its signal carries the member's state into the failure.
    while (!t.signal.aborted) {
      const shown = spawnSync(process.execPath, [bin, "status", "--json"], { env: seedEnv, encoding: "utf8" });
      const member = shown.status === 0 ? JSON.parse(shown.stdout).machines.find(machine => machine.name === "member") : undefined;
      if (member?.state === "ready" && member.version === version) return member;
      last = member ? `${member.state} ${member.version ?? ""}` : shown.stderr;
      await delay(250, undefined, { signal: t.signal }).catch(() => {});
    }
    throw new Error(`member never reported ${version}: ${last}\n${await readFile(join(state, "provider.log"), "utf8").catch(() => "")}`);
  }

  /** `fabric ARGS` as the seed, in the background. */
  function fabric(args, home = seedHome) {
    const child = spawn(process.execPath, [bin, ...args], { env: { ...env, FABRIC_HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const done = new Promise(resolve => child.once("close", code => resolve({ code, stdout, stderr })));
    return { child, done, output: () => ({ stdout, stderr }) };
  }

  return { root, env, seedEnv, seedHome, memberHome, prefix, state, layout, release, installMember, memberVersion, fabric,
    calls: () => readFile(join(state, "calls.log"), "utf8").catch(() => ""), running };
}
