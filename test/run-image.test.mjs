import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { parseReceipt } from "@fabric/contract";
import { checkNative } from "../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { busyboxRoot, cpioFile } from "./root-tar.mjs";
import { mainModule as bin } from "../packages/cli/src/build-dir.ts";
import { needsFederationBuild } from "./built-checkout.mjs";
import { optionalJobReceipt } from "./job-receipt.mjs";

const image = "fabric-test/image:current";
const host = process.arch === "x64" ? "amd64" : process.arch;
const foreign = host === "arm64" ? "amd64" : "arm64";
const identity = revision => `sha256:${revision.repeat(64)}`;
const probe = await checkNative();

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-run-image-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const home = join(directory, "home"), temp = join(directory, "temp");
  await mkdir(temp);
  const log = join(directory, "docker.log"), revision = join(directory, "revision");
  await writeFile(revision, "a");
  await writeFile(join(directory, "docker"), `#!${process.execPath}
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const directory = ${JSON.stringify(directory)};
const host = ${JSON.stringify(host)};
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (process.env.FABRIC_TEST_DOCKER === "offline") {
  console.error("Cannot connect to the Docker daemon");
  process.exit(1);
}
const current = readFileSync(join(directory, "revision"), "utf8");
// FABRIC_TEST_DOCKER_ARCH is the platform Docker describes by default. FABRIC_TEST_DOCKER_PLATFORMS lists those
// that inspect --platform describes, as Docker's containerd store does for a multi-platform image.
const described = args.includes("--platform") ? args[args.indexOf("--platform") + 1].slice(6) : process.env.FABRIC_TEST_DOCKER_ARCH || host;
if (args[0] === "image" && args.includes("--platform") && !(process.env.FABRIC_TEST_DOCKER_PLATFORMS ?? "").split(",").includes(described)) {
  console.error("unknown flag: --platform");
  process.exit(125);
}
switch (args[0]) {
  case "image":
    console.log(JSON.stringify([{
      Id: "sha256:" + current.repeat(64), Os: "linux", Architecture: described,
      Config: { User: "dev:team", WorkingDir: "/work/default", Env: ["LABEL=image", "HOME=/image-home"],
        Entrypoint: ["/bin/sh", "-c", 'printf "%s %s %s %s %s\\\\n" "$LABEL" "$PWD" "$(id -u):$(id -g)" "$HOME" "$1"; cat /generation', "image"],
        Cmd: ["default"] },
    }]));
    break;
  case "create": writeFileSync(join(directory, args[args.indexOf("--name") + 1]), args.at(-1)); break;
  case "cp": writeFileSync(args.at(-1), "team:x:2002:\\n"); break;
  case "export": {
    if (process.env.FABRIC_TEST_DOCKER === "fail" || process.env.FABRIC_TEST_DOCKER === "interrupt") {
      writeFileSync(1, "partial");
      if (process.env.FABRIC_TEST_DOCKER === "interrupt") {
        writeFileSync(join(directory, "export-waiting"), "");
        setInterval(() => {}, 1_000);
      } else {
        console.error("export failed");
        process.exit(1);
      }
    } else {
      const version = readFileSync(join(directory, args.at(-1)), "utf8").at(-1);
      writeFileSync(1, readFileSync(join(directory, version + ".tar")));
    }
    break;
  }
  case "rm": rmSync(join(directory, args.at(-1))); break;
  default: throw new Error("unexpected Docker arguments " + args);
}
`, { mode: 0o700 });
  const commands = async () => existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line)) : [];
  const run = (args, { state, fleet, interrupt, env, action = "run" } = {}) => {
    const child = spawn(process.execPath, [bin, action, ...args], { cwd: directory, signal: t.signal,
      env: { ...process.env, FABRIC_HOME: fleet ?? home, PATH: `${directory}:${process.env.PATH}`, TMPDIR: temp, FABRIC_TEST_DOCKER: state ?? "", ...env },
      stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const completed = once(child, "close").then(([status]) => {
      const json = optionalJobReceipt(fleet ?? home, stderr);
      const receipt = json && parseReceipt(json);
      if (receipt) assert.equal(receipt.ok, true, JSON.stringify(json));
      return { status, stdout, stderr, receipt: receipt?.value };
    });
    if (!interrupt) return completed;
    return (async () => {
      // Wait for the simulated export to have created its partial file.
      while (!existsSync(join(directory, "export-waiting"))) {
        t.signal.throwIfAborted();
        if (child.exitCode !== null) return completed;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      child.kill("SIGINT");
      return completed;
    })();
  };
  const clean = async () => {
    assert.deepEqual((await readdir(directory)).filter(name => name.startsWith("fabric-image-")), []);
    assert.deepEqual(await readdir(temp), []);
    const roots = join(home, "roots");
    // Each image key keeps its build lock file beside the image directory.
    if (existsSync(roots)) for (const name of (await readdir(roots)).filter(name => !name.endsWith(".build.lock"))) {
      assert.match(name, /^[a-f0-9]{64}$/);
      assert.deepEqual((await readdir(join(roots, name))).sort(), ["root.img", "root.json"]);
    }
  };
  return { home, directory, revision, temp, run, clean, commands };
}

async function archives(directory) {
  const busybox = cpioFile(gunzipSync(await readFile(join(probe.imageDir, "initramfs.cpio.gz"))), "bin/busybox");
  for (const revision of ["a", "b"]) {
    await writeFile(join(directory, `${revision}.tar`), busyboxRoot(busybox, [
      { path: "generation", data: `${revision}\n` },
      { path: ".dockerenv", mtime: 123 },
      { path: "work/default", type: "dir", mtime: 123 },
    ]));
  }
}

test("a missing Docker daemon names the prepared-archive alternative", async t => {
  const { run, clean } = await fixture(t);
  const result = await run(["--image", image], { state: "offline" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /needs Docker and a reachable daemon.*Use --root/);
  await clean();
});

test("a local run needs an image for this host's platform and refuses another before exporting it", async t => {
  const { run, commands, clean } = await fixture(t);
  const other = await run(["--no-project", "--image", image, "--", "true"], { env: { FABRIC_TEST_DOCKER_ARCH: foreign } });
  assert.equal(other.status, 1, other.stderr);
  assert.match(other.stderr, new RegExp(`is linux/${foreign}, and this run needs linux/${host}\\. Pull that platform with docker pull --platform linux/${host}`));
  assert.deepEqual((await commands()).map(([action]) => action), ["image", "image"]);
  const explicit = await run(["--no-project", "--image", image, "--platform", `linux/${foreign}`, "--", "true"]);
  assert.equal(explicit.status, 2, explicit.stderr);
  assert.match(explicit.stderr, new RegExp(`A local native VM runs linux/${host} guests\\. Use --preset fleet for linux/${foreign}\\.`));
  assert.equal((await commands()).length, 2);
  await clean();
});

test("a Docker image supplies its defaults and a content-addressed native root", { skip: !probe.available && "needs KVM", timeout: 120_000 }, async t => {
  const { directory, revision, run, commands, clean } = await fixture(t);
  const probeCommand = probe.hypervisor === "vz" ? "sw_vers" : "setpriv";
  const executable = execFileSync("which", [probeCommand], { encoding: "utf8" }).trim();
  const probes = join(directory, "probes");
  await writeFile(join(directory, probeCommand), `#!/bin/sh
if [ "$1" = ${probeCommand === "setpriv" ? "--version" : "-productVersion"} ]; then
  printf 'probe\n' >> ${JSON.stringify(probes)}
fi
exec ${JSON.stringify(executable)} "$@"
`, { mode: 0o700 });
  await archives(directory);
  const args = ["--cpus", "2", "--memory-mib", "512", "--image", image];
  const first = await run(args);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, "image /work/default 1000:2002 /image-home default\na\n");
  assert.equal(first.receipt.root.cache, "miss");
  assert.deepEqual(first.receipt.root.image, { reference: image, identity: identity("a"), platform: `linux/${host}` });
  await writeFile(probes, "");
  // A multi-platform image in Docker's containerd store: the same ID, described for this host only when asked.
  const second = await run([...args, "--no-project", "--env", "LABEL=explicit", "--cwd", "/tmp", "--user", "0",
    "--", "/bin/sh", "-c", 'echo "$LABEL $PWD $(id -u)"; cat /generation'],
  { env: { FABRIC_TEST_DOCKER_ARCH: foreign, FABRIC_TEST_DOCKER_PLATFORMS: host } });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, "explicit /tmp 0\na\n");
  assert.deepEqual(second.receipt.root, { sha256: first.receipt.root.sha256, image: first.receipt.root.image, cache: "hit" });
  assert.ok(second.receipt.timings.startupMs >= second.receipt.timings.bootMs, JSON.stringify(second.receipt.timings));
  assert.equal(await readFile(probes, "utf8"), "probe\n");
  assert.equal((await commands()).filter(([action]) => action === "export").length, 1);
  await writeFile(revision, "b");
  const rebuilt = await run(args);
  assert.equal(rebuilt.status, 0, rebuilt.stderr);
  assert.equal(rebuilt.stdout, "image /work/default 1000:2002 /image-home default\nb\n");
  assert.equal(rebuilt.receipt.root.cache, "miss");
  assert.equal(rebuilt.receipt.root.image.identity, identity("b"));
  assert.notEqual(rebuilt.receipt.root.sha256, first.receipt.root.sha256);
  await clean();
});

test("failed and interrupted image exports remove their container and staging files", { skip: !probe.available && "needs KVM", timeout: 60_000 }, async t => {
  const { run, clean, commands } = await fixture(t);
  const args = ["--no-project", "--image", image, "--user", "0", "--", "true"];
  const failed = await run(args, { state: "fail" });
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /export failed/);
  await clean();
  const interrupted = await run(args, { state: "interrupt", interrupt: true });
  assert.equal(interrupted.status, 130, interrupted.stderr);
  await clean();
  assert.equal((await commands()).filter(([action]) => action === "rm").length, 2);
});

test("native local mounts read and write live files inside the root, with an explicit read-only mode", {
  skip: !probe.available && "needs KVM", timeout: 120_000,
}, async t => {
  const { directory, run, clean } = await fixture(t);
  await archives(directory);
  const source = join(directory, "src");
  await mkdir(source);
  await writeFile(join(source, "in"), "first\n");
  const first = await run(["--root", "a.tar", "--memory-mib", "512", "--cpus", "2", "--mount", "./src:/work",
    "--cwd", "/work", "--", "sh", "-ec", "cat /generation in; echo guest > out"]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, "a\nfirst\n");
  assert.equal(await readFile(join(source, "out"), "utf8"), "guest\n");
  await writeFile(join(source, "in"), "second\n");
  const second = await run(["--image", image, "--user", "0", "--memory-mib", "512", "--cpus", "2", "--mount", `${source}:/work:ro`, "--cwd", "/work",
    "--", "sh", "-ec", "cat /generation in; if (echo guest > forbidden); then exit 99; fi"]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, "a\nsecond\n");
  assert.equal(existsSync(join(source, "forbidden")), false);
  await clean();
});

test("fleet refuses an image before Docker when no ready provider runs a platform for it", {
  skip: unixSocketUnavailable || needsFederationBuild, timeout: 60_000,
}, async t => {
  const { run, commands } = await fixture(t);
  const previous = process.env.FABRIC_NATIVE_IMAGE_DIR;
  let started;
  try {
    // Without a native image every loopback provider is Wasm-only.
    process.env.FABRIC_NATIVE_IMAGE_DIR = join(import.meta.dirname, "missing-native-image");
    started = await startLoopbackFleet(t.signal);
  } finally {
    if (previous === undefined) delete process.env.FABRIC_NATIVE_IMAGE_DIR;
    else process.env.FABRIC_NATIVE_IMAGE_DIR = previous;
  }
  await using cluster = started;
  const none = await run(["--preset", "fleet", "--image", image], { fleet: cluster.home });
  assert.equal(none.status, 2, none.stderr);
  assert.match(none.stderr, /No ready provider runs native VM guests, which image fabric-test\/image:current needs\./);
  const explicit = await run(["--preset", "fleet", "--platform", `linux/${foreign}`, "--image", image], { fleet: cluster.home });
  assert.equal(explicit.status, 2, explicit.stderr);
  assert.match(explicit.stderr, new RegExp(`No ready provider runs linux/${foreign} native VM guests for image fabric-test/image:current\\.`));
  assert.deepEqual(await commands(), []);
});

test("fleet exports an image ID once for its providers' platform and prepares a retag anew", {
  skip: !probe.available ? "needs KVM" : unixSocketUnavailable || needsFederationBuild,
  timeout: 180_000,
}, async t => {
  const { directory, revision, run, commands, clean } = await fixture(t);
  await archives(directory);
  await using cluster = await startLoopbackFleet(t.signal);
  const args = ["--preset", "fleet", "--image", image, "--memory-mib", "512", "--cpus", "2"];
  const count = async action => (await commands()).filter(([name]) => name === action).length;
  const first = await run(args, { fleet: cluster.home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, "image /work/default 1000:2002 /image-home default\na\n");
  assert.equal(first.receipt.root.cache, "miss");
  assert.deepEqual(first.receipt.root.image, { reference: image, identity: identity("a"), platform: `linux/${host}` });
  assert.match(first.stderr, /received \d+ root archive bytes/);
  assert.equal(await count("export"), 1);
  await clean();
  // The same image ID neither exports nor reads its archive again, and the provider already holds its root.
  const second = await run(args, { fleet: cluster.home });
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(second.receipt.root, { sha256: first.receipt.root.sha256, image: first.receipt.root.image, cache: "hit" });
  assert.doesNotMatch(second.stderr, /received .*root archive bytes/);
  assert.equal(await count("export"), 1);
  await clean();
  await writeFile(revision, "b");
  const retagged = await run(args, { fleet: cluster.home });
  assert.equal(retagged.status, 0, retagged.stderr);
  assert.equal(retagged.stdout, "image /work/default 1000:2002 /image-home default\nb\n");
  assert.equal(retagged.receipt.root.cache, "miss");
  assert.equal(retagged.receipt.root.image.identity, identity("b"));
  assert.equal(await count("export"), 2);
  for (const command of await commands()) {
    if (command[0] === "create") assert.equal(command[command.indexOf("--platform") + 1], `linux/${host}`);
  }
  await clean();
});

test("groups reuse a native workspace root and publish separate verified edits without touching the source", {
  skip: !probe.available ? "needs KVM" : unixSocketUnavailable || needsFederationBuild, timeout: 180_000,
}, async t => {
  const { directory, run } = await fixture(t);
  await archives(directory);
  await using cluster = await startLoopbackFleet(t.signal);
  await cluster.join("fleet-2");
  const source = join(directory, "source");
  await mkdir(source);
  await writeFile(join(source, "base"), "original");
  await mkdir(join(source, "shared"));
  await chmod(join(source, "shared"), 0o1777);
  await writeFile(join(source, "same"), "same");
  await symlink("base", join(source, "link"));
  const groups = ["alpha", "beta"].map((id, i) => ({
    id, provider: "fleet-" + (i + 1), cpus: 1, memoryMiB: 512, changes: ["base", "same", "link", "new", "shared"], outputs: [],
    command: ["sh", "-ec", 'test "$(/bin/busybox awk \'$3 == "tmpfs" { print $2 }\' /proc/mounts)" = /dev/shm; ' +
      "/bin/busybox grep -q ' / overlay .*upperdir=/run/fabric/work/upper' /proc/mounts; /bin/busybox grep -q ' / overlay .*redirect_dir=on' /proc/mounts; " +
      'test "$PWD" = /workspace; test "$(cat link)" = "$1"; /bin/busybox chmod 0777 shared; rm base; printf same >same; printf %s "$2" >new; rm link; /bin/busybox ln -s new link', "sh", "original", id],
  }));
  const execute = async (out, expected, incremental = true) => {
    for (const group of groups) group.command[4] = expected;
    await writeFile(join(directory, "plan.json"), JSON.stringify({ groups }));
    const result = await run(["plan.json", "--image", image, "--workspace", source, ...(incremental ? ["--incremental"] : []), "--out", out, "--deadline", "90s", "--json"],
      { action: "groups", fleet: cluster.home });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.published, true);
    assert.equal(new Set(report.groups.map(g => g.provider.id)).size, 2);
    assert.equal(new Set(report.groups.map(g => g.outcome.receipt.root.sha256)).size, 1);
    for (const { id, changeCount } of report.groups) {
      assert.equal(changeCount, 4);
      const files = join(directory, out, id);
      const changes = JSON.parse(await readFile(join(files, ".fabric-changes.json"), "utf8"));
      assert.deepEqual(changes.map(c => c.path), ["base", "link", "new", "shared"]);
      assert.equal(changes[3].before.mode, 0o1777);
      assert.equal(changes[3].after.mode, 0o777);
      assert.equal(changes[0].after, null);
      assert.deepEqual(changes[1].after, { kind: "symlink", target: "new" });
      assert.equal(await readFile(join(files, ".fabric-changes.bin"), "utf8"), id);
    }
    assert.equal(await readFile(join(source, "link"), "utf8"), expected);
    assert.equal(existsSync(join(source, "new")), false);
    return report;
  };
  const first = await execute("cold", "original");
  const second = await execute("warm", "original");
  assert.equal(first.workspaceSha256, second.workspaceSha256);
  assert.deepEqual(second.groups.map(g => g.outcome.receipt.root.cache), ["hit", "hit"]);
  await writeFile(join(source, "base"), "modified");
  const edited = await execute("edited", "modified");
  assert.notEqual(edited.workspaceSha256, first.workspaceSha256);
  assert.equal(edited.workspaceEditCount, 1);
  for (const group of edited.groups) {
    assert.equal(group.outcome.receipt.root.sha256, first.groups[0].outcome.receipt.root.sha256);
    assert.equal(group.outcome.receipt.root.cache, "hit");
  }
  const rebuilt = await execute("rebuilt", "modified", false);
  assert.notEqual(rebuilt.groups[0].outcome.receipt.root.sha256, first.groups[0].outcome.receipt.root.sha256);
});
