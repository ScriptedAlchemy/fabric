import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { buildImage, ImageSetupError } from "../src/container-image.ts";
import { createFabric } from "../src/sdk.ts";
import { buildCalls, fakeDocker, gitRepository, hostPlatform, shape, tarNames, trackedFiles } from "./support/fake-docker.mjs";

const loop = "while :; do sleep 3600; done";
const identity = `sha256:${"c".repeat(64)}`;
const execFlags = (name, { user = "0", cwd, env = {}, interactive = false } = {}) => [
  "exec", ...(interactive ? ["--interactive"] : []), "--user", user, ...(cwd ? ["--workdir", cwd] : []),
  ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]), name,
];

async function containerName(fake) {
  const [run] = (await fake.calls()).filter(call => call.args[0] === "run");
  assert.ok(run, "the build started a container");
  return run.args[run.args.indexOf("--name") + 1];
}

/** Whatever the outcome, a build leaves its container removed once, staging empty and no stray file beside out. */
async function assertClean(fake, { expectOut = false } = {}) {
  const calls = await fake.calls();
  const removals = calls.filter(call => call.args[0] === "rm");
  const runs = calls.filter(call => call.args[0] === "run");
  assert.equal(removals.length, runs.length, "each container is removed exactly once");
  assert.deepEqual(removals.map(call => call.args.at(-1)).sort(), runs.map(call => call.args[call.args.indexOf("--name") + 1]).sort());
  if (removals.length) assert.equal(calls.at(-1), removals.at(-1), "removal is the last docker call");
  assert.deepEqual(fake.containers(), [], "no container is left");
  const staging = existsSync(fake.staging) ? await readdir(fake.staging) : [];
  assert.deepEqual(staging, [], "staging is empty");
  assert.deepEqual(await readdir(fake.outDir), expectOut ? ["image.tar"] : [], "nothing but the finished archive sits beside out");
}

test("a build runs setup in order, copies only tracked inputs, drops /fabric before the export and saves the archive", async t => {
  const fake = await fakeDocker(t, { rules: [{ prefix: ["echo", "one"], stdout: "one\n" }] });
  fake.use();
  const repository = await gitRepository(t);
  const seen = {};
  const outputs = [];
  const built = await buildImage({
    from: "ghcr.io/example/runner:1.0",
    inputs: { project: repository },
    async setup(image) {
      seen.inputs = { ...image.inputs };
      seen.signal = image.signal;
      assert.equal(existsSync(fake.out), false, "nothing is at out while setup runs");
      const one = await image.exec(["echo", "one"]);
      assert.deepEqual(one, { exitCode: 0, stdout: "one\n", stderr: "" });
      await image.exec(["sh", "-c", "echo two"], { cwd: "/work", env: { A: "1", B: "two words" }, user: "builder" });
      await image.exec(["cat"], { stdin: "payload" });
      await image.install("git", "curl");
    },
  }, { out: fake.out, home: fake.home, signal: t.signal, onOutput: (chunk, stream) => outputs.push([stream, Buffer.from(chunk).toString()]) });

  const name = await containerName(fake);
  assert.match(name, /^fabric-image-/);
  const calls = await fake.calls();
  const all = buildCalls(calls);

  // docker run: the base image by its immutable ID, kept alive by an idle loop.
  const run = all[0].args;
  assert.deepEqual(run.slice(0, 6), ["run", "--detach", "--platform", hostPlatform, "--name", name]);
  assert.equal(run[run.indexOf("--label") + 1], "fabric.image-build=1");
  assert.equal(run[run.indexOf("--entrypoint") + 1], "/bin/sh");
  assert.deepEqual(run.slice(-3), [identity, "-c", loop]);

  // Inputs: the directory is made, then the staged tracked files are copied in, before any setup command.
  assert.deepEqual(all[1].args, [...execFlags(name), "mkdir", "-p", "/fabric/inputs/project"]);
  assert.deepEqual(seen.inputs, { project: "/fabric/inputs/project" });
  const copy = all[2];
  assert.equal(copy.args[0], "cp");
  assert.equal(copy.args[1], "--");
  assert.equal(copy.args[3], `${name}:/fabric/inputs/project`);
  assert.ok(copy.args[2].endsWith("/."));
  const staged = [await realpath(fake.home), fake.home];
  assert.ok(staged.some(home => copy.args[2].startsWith(join(home, "staging", "image-build"))), `staged under the home: ${copy.args[2]}`);
  assert.deepEqual(Object.keys(copy.copied).sort(), trackedFiles, "only Git-tracked files are copied; no untracked, ignored or .git file");
  assert.equal(Buffer.from(copy.copied["src/a.txt"], "base64").toString(), "alpha\n");

  // Setup commands, with the exact docker exec argv after the flags.
  assert.deepEqual(all[3].args, [...execFlags(name), "echo", "one"]);
  assert.deepEqual(all[4].args, [...execFlags(name, { user: "builder", cwd: "/work", env: { A: "1", B: "two words" } }), "sh", "-c", "echo two"]);
  assert.deepEqual(all[5].args, [...execFlags(name, { interactive: true }), "cat"]);
  assert.equal(Buffer.from(all[5].exec.stdin, "base64").toString(), "payload");

  // install: a probe, then the package manager's own commands as root, then the lists are dropped.
  const install = all.slice(6, -4);
  assert.ok(install.length >= 2, "install probes and runs the package manager");
  assert.ok(install.every(call => call.args[0] === "exec" && call.args[call.args.indexOf("--user") + 1] === "0"), "install runs as root");
  const installed = install.find(call => call.exec.argv[0] === "apt-get" && call.exec.argv.includes("install"));
  assert.ok(installed, "apt-get install ran, because the container reports apt-get");
  assert.deepEqual(installed.exec.argv.slice(-2), ["git", "curl"]);

  // The tail: /fabric is deleted, the container stopped, exported and removed, in that order.
  assert.deepEqual(all.slice(-4).map(call => call.args[0] === "exec" ? [call.args[0], ...call.exec.argv] : [call.args[0]]), [
    ["exec", "rm", "-rf", "/fabric"], ["kill"], ["export"], ["rm"],
  ]);
  assert.deepEqual(all.at(-3).args, ["kill", name]);
  assert.deepEqual(all.at(-2).args, ["export", name]);
  assert.deepEqual(all.at(-1).args, ["rm", "--force", "--volumes", name]);
  assert.equal(all.filter(call => call.args[0] === "rm").length, 1);
  assert.equal(all.at(-1), calls.at(-1));

  // The saved archive holds the container's files and none of the inputs.
  const saved = await readFile(fake.out);
  const names = tarNames(saved);
  assert.ok(names.includes("etc/os-release") && names.includes("usr/bin/tool"), names.join(", "));
  assert.deepEqual(names.filter(entry => /fabric/.test(entry)), [], "no input or /fabric entry is saved");
  assert.equal(built.archive, fake.out);
  assert.equal(built.sha256, createHash("sha256").update(saved).digest("hex"));
  assert.equal(built.bytes, saved.length);
  assert.equal((await stat(fake.out)).size, built.bytes);
  assert.equal(built.platform, hostPlatform);
  assert.deepEqual(built.base, { reference: "ghcr.io/example/runner:1.0", identity });
  assert.equal(built.user, "runner");
  assert.equal(built.cwd, "/home/runner");
  assert.deepEqual(built.env, { PATH: "/usr/local/bin:/usr/bin:/bin", IMAGE_FLAG: "1" });
  assert.deepEqual(built.command, ["/entry", "--serve"]);
  assert.equal(seen.signal.aborted, false);
  assert.ok(outputs.some(([stream, text]) => stream === "stdout" && text === "one\n"), `onOutput saw the command's stdout: ${JSON.stringify(outputs)}`);
  await assertClean(fake, { expectOut: true });
});

test("a build without inputs creates and removes nothing under /fabric, and an explicit platform reaches docker and the result", async t => {
  const fake = await fakeDocker(t);
  fake.use();
  const platform = hostPlatform === "linux/arm64" ? "linux/amd64" : "linux/arm64";
  const built = await buildImage({ from: "ubuntu:24.04", platform, setup: image => image.exec(["true"]) }, { out: fake.out, home: fake.home });
  const calls = buildCalls(await fake.calls());
  assert.deepEqual(shape(calls).map(entry => entry.split(" ")[0]), ["run", "exec", "kill", "export", "rm"]);
  assert.equal(calls[0].args[calls[0].args.indexOf("--platform") + 1], platform);
  assert.equal(built.platform, platform);
  assert.equal((await fake.calls()).filter(call => call.args[0] === "cp").length, 0);
  assert.ok(!shape(calls).some(entry => entry.includes("/fabric")));
  await assertClean(fake, { expectOut: true });
});

test("a missing base image is pulled for the build's platform", async t => {
  const fake = await fakeDocker(t, { image: { missing: true } });
  fake.use();
  await buildImage({ from: "ghcr.io/example/runner:1.0" }, { out: fake.out, home: fake.home });
  const pull = (await fake.calls()).find(call => call.args[0] === "pull");
  assert.deepEqual(pull.args, ["pull", "--platform", hostPlatform, "--", "ghcr.io/example/runner:1.0"]);
  await assertClean(fake, { expectOut: true });
});

test("exec returns output and allowFailure keeps going, while a failing command rejects with the argv, status and stderr", async t => {
  const fake = await fakeDocker(t, { rules: [
    { prefix: ["probe-tool"], exitCode: 3, stdout: "out\n", stderr: "err\n" },
    { prefix: ["compile"], exitCode: 7, stderr: `${"noise\n".repeat(500)}the last line explains\n` },
  ] });
  fake.use();
  let allowed;
  await assert.rejects(buildImage({
    from: "ubuntu:24.04",
    async setup(image) {
      allowed = await image.exec(["probe-tool", "--flag"], { allowFailure: true });
      await image.exec(["compile", "--release"]);
      assert.fail("setup continued after a failed command");
    },
  }, { out: fake.out, home: fake.home }), error => {
    assert.ok(error instanceof ImageSetupError, String(error));
    assert.deepEqual(error.argv, ["compile", "--release"]);
    assert.equal(error.exitCode, 7);
    assert.match(error.stderr, /the last line explains\n$/);
    assert.match(error.message, /compile --release/);
    assert.match(error.message, /the last line explains/);
    return true;
  });
  assert.deepEqual(allowed, { exitCode: 3, stdout: "out\n", stderr: "err\n" });
  await assertClean(fake);
});

test("a setup callback that throws fails the build with its own error and leaves nothing", async t => {
  const fake = await fakeDocker(t);
  fake.use();
  const boom = new Error("recipe bug");
  await assert.rejects(buildImage({ from: "ubuntu:24.04", setup: async image => { await image.exec(["true"]); throw boom; } },
    { out: fake.out, home: fake.home }), error => error === boom || error.cause === boom);
  assert.equal((await fake.verbs()).includes("export"), false, "a failed setup is never exported");
  await assertClean(fake);
});

test("a failing /fabric cleanup or export fails the build and leaves nothing at out", async t => {
  for (const [label, config, pattern] of [
    ["cleanup", { rules: [{ prefix: ["rm", "-rf", "/fabric"], exitCode: 1, stderr: "rm: busy\n" }] }, /rm -rf \/fabric/],
    ["export", { export: "fail" }, /export failed|no space left/],
  ]) {
    await t.test(label, async sub => {
      const fake = await fakeDocker(sub, config);
      fake.use();
      const repository = await gitRepository(sub);
      await assert.rejects(buildImage({ from: "ubuntu:24.04", inputs: { project: repository } }, { out: fake.out, home: fake.home }), pattern);
      await assertClean(fake);
    });
  }
});

test("an existing out is refused before any docker call and left alone unless replace is set", async t => {
  const fake = await fakeDocker(t);
  fake.use();
  await writeFile(fake.out, "old archive");
  await assert.rejects(buildImage({ from: "ubuntu:24.04" }, { out: fake.out, home: fake.home }), /already exists/);
  assert.deepEqual(await fake.calls(), [], "no docker call precedes the refusal");
  assert.equal(await readFile(fake.out, "utf8"), "old archive");
  assert.deepEqual(await readdir(fake.outDir), ["image.tar"]);

  // A failed replacing build keeps the old file whole.
  const boom = new Error("setup failed");
  await assert.rejects(buildImage({ from: "ubuntu:24.04", setup() { throw boom; } }, { out: fake.out, home: fake.home, replace: true }),
    error => error === boom || error.cause === boom);
  assert.equal(await readFile(fake.out, "utf8"), "old archive");
  assert.deepEqual(await readdir(fake.outDir), ["image.tar"]);

  // A successful one swaps it for the new archive in one step.
  const seen = [];
  const built = await buildImage({ from: "ubuntu:24.04", async setup() { seen.push(await readFile(fake.out, "utf8")); } },
    { out: fake.out, home: fake.home, replace: true });
  assert.deepEqual(seen, ["old archive"], "the old archive stays in place while setup runs");
  const saved = await readFile(fake.out);
  assert.notEqual(saved.toString(), "old archive");
  assert.equal(built.sha256, createHash("sha256").update(saved).digest("hex"));
  assert.deepEqual(await readdir(fake.outDir), ["image.tar"]);
  assert.deepEqual(fake.containers(), []);
});

test("cancelling during a long setup command removes the container and saves nothing", async t => {
  const fake = await fakeDocker(t, { rules: [{ prefix: ["sleep", "1000"], hang: true }] });
  fake.use();
  const stop = new AbortController(), reason = new Error("caller cancelled the build");
  let setupSignal;
  const settled = { done: false };
  const building = buildImage({ from: "ubuntu:24.04", async setup(image) { setupSignal = image.signal; await image.exec(["sleep", "1000"]); } },
    { out: fake.out, home: fake.home, signal: AbortSignal.any([t.signal, stop.signal]) });
  const cancelled = assert.rejects(building, error => error === reason).finally(() => { settled.done = true; });
  await fake.parked(settled);
  stop.abort(reason);
  await cancelled;
  assert.equal(setupSignal.aborted, true, "the setup hook sees the abort");
  assert.equal((await fake.verbs()).includes("export"), false);
  await assertClean(fake);
});

test("cancelling during the export removes the container and the partial archive", async t => {
  const fake = await fakeDocker(t, { export: "hang" });
  fake.use();
  const stop = new AbortController(), reason = new Error("caller cancelled the export");
  const settled = { done: false };
  const building = buildImage({ from: "ubuntu:24.04" }, { out: fake.out, home: fake.home, signal: AbortSignal.any([t.signal, stop.signal]) });
  const cancelled = assert.rejects(building, error => error === reason).finally(() => { settled.done = true; });
  await fake.parked(settled);
  stop.abort(reason);
  await cancelled;
  await assertClean(fake);
});

test("an already aborted signal rejects with its reason before any docker call", async t => {
  const fake = await fakeDocker(t);
  fake.use();
  const reason = new Error("never started");
  await assert.rejects(buildImage({ from: "ubuntu:24.04" }, { out: fake.out, home: fake.home, signal: AbortSignal.abort(reason) }), error => error === reason);
  assert.deepEqual(await fake.calls(), []);
  await assertClean(fake);
});

test("install uses the package manager the container reports", async t => {
  for (const [manager, expected] of [
    ["apt-get", ["apt-get", "install", "-y", "--no-install-recommends", "git", "curl"]],
    ["apk", ["apk", "add", "--no-cache", "git", "curl"]],
    ["dnf", ["dnf", "install", "-y", "git", "curl"]],
  ]) {
    await t.test(manager, async sub => {
      const fake = await fakeDocker(sub, { binaries: [manager] });
      fake.use();
      await buildImage({ from: "base:1", setup: image => image.install("git", "curl") }, { out: fake.out, home: fake.home });
      const execs = (await fake.calls()).filter(call => call.exec && !call.exec.probe).map(call => call.exec.argv);
      assert.deepEqual(execs.find(argv => argv.includes("curl")), expected);
      // Every other manager is never run.
      const others = ["apt-get", "apk", "dnf", "microdnf", "yum", "zypper"].filter(other => other !== manager);
      assert.ok(!execs.some(argv => others.includes(argv[0])), `only ${manager} ran: ${JSON.stringify(execs)}`);
      await assertClean(fake, { expectOut: true });
    });
  }
});

test("install refuses an image without a package manager and bad package names, and runs no package command", async t => {
  const fake = await fakeDocker(t, { binaries: [] });
  fake.use();
  await assert.rejects(buildImage({ from: "scratchish:1", setup: image => image.install("git") }, { out: fake.out, home: fake.home }),
    error => /package manager/i.test(error.message) && /apt-get/.test(error.message));
  await assertClean(fake);

  const apt = await fakeDocker(t);
  apt.use();
  for (const name of ["--yes", "-oAPT::Get::Assume-Yes=true", "git\0--yes", "", "two words", "$(id)", "a;b"]) {
    await assert.rejects(buildImage({ from: "base:1", setup: image => image.install("git", name) }, { out: apt.out, home: apt.home }),
      /package/i, JSON.stringify(name));
    await assertClean(apt);
  }
  await assert.rejects(buildImage({ from: "base:1", setup: image => image.install() }, { out: apt.out, home: apt.home }), /package/i);
  const ran = (await apt.calls()).filter(call => call.exec && !call.exec.probe).map(call => call.exec.argv.join(" "));
  assert.deepEqual(ran.filter(line => /\binstall\b/.test(line)), [], "no install command ran for a refused package list");
});

test("exec refuses arguments that are not an explicit argv", async t => {
  const fake = await fakeDocker(t);
  fake.use();
  for (const argv of ["echo hi", [], [""], ["echo", "a\0b"], [1]]) {
    await assert.rejects(buildImage({ from: "base:1", setup: image => image.exec(argv) }, { out: fake.out, home: fake.home }), TypeError, JSON.stringify(argv));
    await assertClean(fake);
  }
  assert.deepEqual((await fake.calls()).filter(call => call.exec && !call.exec.probe), []);
});

test("an input that is not a tracked Git directory fails the build", async t => {
  const fake = await fakeDocker(t);
  fake.use();
  await mkdir(join(fake.directory, "plain"));
  await writeFile(join(fake.directory, "plain", "file"), "x");
  await assert.rejects(buildImage({ from: "base:1", inputs: { plain: join(fake.directory, "plain") } }, { out: fake.out, home: fake.home }), /Git/);
  await assertClean(fake);
});

test("a recipe needs a base image reference, a valid platform and simple input names", async t => {
  const fake = await fakeDocker(t);
  fake.use();
  for (const recipe of [{}, { from: "" }, { from: "--rm" }, { from: "x", platform: "arm64" }, { from: "x", inputs: { "../up": "." } }, { from: "x", setup: "not a function" }]) {
    await assert.rejects(buildImage(recipe, { out: fake.out, home: fake.home }), TypeError, JSON.stringify(recipe));
  }
  assert.deepEqual(await fake.calls(), []);
});

test("the client buildImage uses its home and project directory and stops with the client", async t => {
  const fake = await fakeDocker(t);
  fake.use();
  const repository = await gitRepository(t, fake.directory);
  const relative = repository.slice(fake.directory.length + 1);
  {
    await using client = createFabric({ home: fake.home, project: fake.directory });
    const built = await client.buildImage({ from: "ubuntu:24.04", inputs: { project: relative } }, { out: fake.out });
    assert.equal(built.archive, fake.out);
  }
  const copy = (await fake.calls()).find(call => call.args[0] === "cp");
  assert.deepEqual(Object.keys(copy.copied).sort(), trackedFiles);
  assert.ok(existsSync(join(fake.home, "staging")), "staging lives under the client's home");
  await assertClean(fake, { expectOut: true });

  // Closing the client cancels a build it is running, with the client's own reason.
  await fake.configure({ rules: [{ prefix: ["sleep", "1000"], hang: true }] });
  await rm(fake.out);
  const settled = { done: false };
  const client = createFabric({ home: fake.home, project: fake.directory });
  const building = client.buildImage({ from: "ubuntu:24.04", async setup(image) { await image.exec(["sleep", "1000"]); } }, { out: fake.out })
    .then(() => assert.fail("the build finished"), error => error).finally(() => { settled.done = true; });
  await fake.parked(settled);
  await client.close();
  assert.match(String((await building).message), /Fabric client closed/);
  assert.equal(existsSync(fake.out), false);
  assert.deepEqual(fake.containers(), []);
});
