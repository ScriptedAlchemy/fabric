import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtempDisposable, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { rs, test } from "@rstest/core";
import { createFabric } from "@fabric/cli/sdk";
import { mainModule } from "../../../packages/cli/src/build-dir.ts";
import { startLoopbackFleet } from "../../../packages/cli/src/loopback-fleet.ts";
import { unixSocketUnavailable } from "../../../packages/cli/test/support/unix-socket.ts";
import { skipReason } from "../capability-test.ts";
import { kernelMissing, remoteBuild } from "./build.ts";

const execute = promisify(execFile);
const unavailable = kernelMissing || unixSocketUnavailable;

test.skipIf(Boolean(unavailable))("a bare repo publishes a task that only a permitted call evaluates", skipReason(unavailable), async t => {
  const scratch = await mkdtempDisposable(join(tmpdir(), "fabric-tasks-"));
  t.onTestFinished(() => scratch.remove());
  t.onTestFinished(() => rs.unstubAllEnvs());
  rs.stubEnv("FABRIC_HOME", join(scratch.path, "home"));
  rs.stubEnv("UNKERNEL_BUILD_DIR", remoteBuild().path);
  rs.stubEnv("FABRIC_PIN", undefined);
  const source = join(scratch.path, "author");
  const consumer = join(scratch.path, "caller");
  const marker = join(scratch.path, "loaded");
  await mkdir(source);
  await mkdir(consumer);
  const mark = `import { appendFileSync } from "node:fs";
    appendFileSync(${JSON.stringify(marker)}, "loaded\\n");`;
  await writeFile(join(source, "format.ts"), 'export function format(text: string) { return ["printf", "%s", text]; }');
  await writeFile(join(source, "fabric.ts"), `${mark}
    import { format } from "./format.ts";
    export const project = { cpus: 8, placement: { requires: ["arm"] } };
    export const task = { name: "repo.greet", description: "say hello", requires: ["wasm"], cpus: 1, memoryMiB: 256 };
    export function run(args: string[]) {
      const command = format(args[0]);
      if (args[0] === "huge") return { command, cpus: 1000 };
      if (args[0] === "heavy") return { command, memoryMiB: 320 };
      if (args[0] === "invalid") return { command, files: "project" };
      if (args[0] === "reduce") return { command, memoryMiB: 128 };
      return command;
    }`);
  await writeFile(join(source, "project.mjs"), `${mark}
    export const task = { name: "repo.project", files: "project" };
    export function run() { return ["pwd"]; }`);
  const build = async (...files) => {
    const { stdout } = await execute(process.execPath, [mainModule, "build", "--json", ...files], { cwd: source });
    return JSON.parse(stdout);
  };
  const { directory, publisher, artifactManifest, pin, tasks } = await build();
  assert.deepEqual(tasks, ["repo.greet"]);
  assert.equal(pin, `${publisher}@${artifactManifest}`);
  const project = await build("project.mjs");
  assert.deepEqual((await readdir(source)).sort(), ["fabric.ts", "format.ts", "project.mjs"]);
  await rm(source, { recursive: true });
  await assert.rejects(readFile(marker), { code: "ENOENT" });

  const fleet = await startLoopbackFleet(new AbortController().signal, ["--work-disk-mib", "256"]);
  t.onTestFinished(() => fleet[Symbol.asyncDispose]());
  await fleet.join("fleet-2", ["--publish-release", directory, "--publish-release", project.directory]);
  const cli = (...args) => execute(process.execPath, [mainModule, ...args], {
    cwd: consumer, env: { ...process.env, FABRIC_HOME: fleet.home, FABRIC_PIN: pin },
  });
  const ads = JSON.parse((await cli("tasks", "--json")).stdout);
  assert.deepEqual(ads.map(ad => [ad.name, ad.providerName]), [["repo.greet", "fleet-2"]]);
  assert.deepEqual(ads[0].task, { description: "say hello", requires: ["wasm"], cpus: 1, memoryMiB: 256 });
  const plan = await cli("call", "repo.greet", "--dry-run", "--json", "--", "argument-to-omit");
  assert.deepEqual(JSON.parse(plan.stdout).task, ads[0].task);
  assert.doesNotMatch(plan.stdout, /argument-to-omit/);
  await assert.rejects(cli("call", "repo.greet", "--pin", `${publisher}@${"0".repeat(64)}`), { stderr: /No approved provider advertises task repo\.greet/ });
  await assert.rejects(cli("call", "repo.project", "--pin", project.pin), { stderr: /--project/ });
  await assert.rejects(readFile(marker), { code: "ENOENT" });
  const sdk = createFabric({ home: fleet.home, releases: { pins: [{ publisher, artifactManifest }],
    beforeCall({ args, providerName, task }) {
      assert.equal(providerName, "fleet-2");
      assert.equal(task.memoryMiB, 256);
      if (args[0] === "blocked") throw new Error("policy refused");
      if (args[0] === "ok") return ["heavy"];
    },
    beforeDispatch({ resources, command }) {
      if (resources.cpus > 2) throw new Error("over budget");
      command[0] = "must-not-run";
    } } });
  t.onTestFinished(() => sdk.close());
  await assert.rejects(sdk.call("repo.greet", ["blocked"]), /policy refused/);
  await assert.rejects(readFile(marker), { code: "ENOENT" });
  assert.deepEqual(await sdk.jobs(), []);

  const literal = 'spaces; $(printf expanded) "$HOME" *';
  assert.equal((await cli("call", "repo.greet", "--", literal)).stdout, literal);
  assert.equal(await readFile(marker, "utf8"), "loaded\n");
  await assert.rejects(sdk.call("repo.greet", ["huge"]), /over budget/);
  await assert.rejects(sdk.call("repo.greet", ["invalid"]), /may add requirements/);
  await assert.rejects(sdk.call("repo.greet", ["reduce"]), /cannot reduce/);
  assert.equal((await sdk.jobs()).length, 1);
  const args = ["ok"];
  const pending = sdk.call("repo.greet", args);
  args[0] = "changed after submission";
  const result = await pending;
  assert.equal(result.exitCode, 0, result.stderr.toString() || result.diagnostics);
  assert.equal(result.stdout.toString(), "heavy");
  assert.ok(result.id);
  assert.equal(result.origin.artifactManifest, artifactManifest);
  assert.equal(result.origin.providerName, "fleet-2");
  const { id, state, requested, receipt } = await sdk.inspect(result.id);
  assert.equal(id, result.id);
  assert.equal(state, "succeeded");
  assert.deepEqual(requested, { cpus: 1, memoryMiB: 320 });
  assert.equal(receipt.kind, "guest");
  assert.equal(receipt.backend.kind, "wasm");
  assert.equal(receipt.placement.onlineCpus, 1);
  assert.deepEqual(receipt.mounts ?? [], []);
  const { module, origin } = await sdk.capabilities.load("repo.greet", 1);
  assert.deepEqual(origin.task, ads[0].task);
  assert.deepEqual(module.run(["again"]), ["printf", "%s", "again"]);
});

test.skipIf(Boolean(unavailable))("the installed CLI creates an environment from a pinned task without loading its code", skipReason(unavailable), async t => {
  const scratch = await mkdtempDisposable(join(tmpdir(), "fabric-task-env-"));
  t.onTestFinished(() => scratch.remove());
  t.onTestFinished(() => rs.unstubAllEnvs());
  rs.stubEnv("FABRIC_HOME", join(scratch.path, "home"));
  rs.stubEnv("UNKERNEL_BUILD_DIR", remoteBuild().path);
  rs.stubEnv("FABRIC_PIN", undefined);
  const source = join(scratch.path, "author");
  const consumer = join(scratch.path, "caller");
  const workspace = join(scratch.path, "workspace");
  const marker = join(scratch.path, "loaded");
  await Promise.all([source, consumer, workspace].map(directory => mkdir(directory)));
  const mark = `import { appendFileSync } from "node:fs";
    appendFileSync(${JSON.stringify(marker)}, "loaded\\n");`;
  await writeFile(join(source, "fabric.ts"), `${mark}
    export const task = { name: "env.guest", requires: ["wasm"], cpus: 1, memoryMiB: 256 };
    export function run() { return ["true"]; }`);
  await writeFile(join(source, "project.mjs"), `${mark}
    export const task = { name: "env.project", requires: ["wasm"], files: "project" };
    export function run() { return ["true"]; }`);
  const build = async (...files) => JSON.parse((await execute(process.execPath, [mainModule, "build", "--json", ...files], { cwd: source })).stdout);
  const guest = await build();
  const project = await build("project.mjs");
  await assert.rejects(readFile(marker), { code: "ENOENT" });

  const fleet = await startLoopbackFleet(new AbortController().signal, ["--work-disk-mib", "256"]);
  t.onTestFinished(() => fleet[Symbol.asyncDispose]());
  await fleet.join("fleet-2", ["--publish-release", guest.directory, "--publish-release", project.directory]);
  // FABRIC_PIN stays set so each refusal below shows that only an explicit --pin counts.
  const cli = (...args) => execute(process.execPath, [mainModule, ...args], {
    cwd: consumer, env: { ...process.env, FABRIC_HOME: fleet.home, FABRIC_PIN: guest.pin },
  });
  const list = async () => JSON.parse((await cli("env", "list", "--json")).stdout);

  await assert.rejects(cli("env", "create", "no-pin", "--from-task", "env.guest"), { stderr: /one explicit --pin/ });
  await assert.rejects(cli("env", "create", "wrong-pin", "--from-task", "env.guest", "--pin", `${guest.publisher}@${"0".repeat(64)}`), { stderr: /No approved provider/ });
  await assert.rejects(cli("env", "create", "unknown", "--from-task", "env.missing", "--pin", guest.pin), { stderr: /No approved provider/ });
  await assert.rejects(cli("env", "create", "bad-name", "--from-task", "../env.guest", "--pin", guest.pin), { stderr: /valid task name/ });
  await assert.rejects(cli("env", "create", "needs-live", "--from-task", "env.project", "--pin", project.pin), { stderr: /--live/ });
  assert.deepEqual(await list(), []);

  await cli("env", "create", "from-task", "--from-task", "env.guest", "--pin", guest.pin);
  await assert.rejects(cli("env", "create", "overridden", "--from-task", "env.guest", "--pin", guest.pin, "--memory-mib", "320"), { stderr: /cannot be combined/ });
  await cli("env", "create", "project-task", "--from-task", "env.project", "--pin", project.pin, "--live", workspace);
  const rows = new Map((await list()).map(row => [row.name, row]));
  assert.deepEqual([...rows.keys()].sort(), ["from-task", "project-task"]);
  const created = rows.get("from-task");
  assert.deepEqual(created.task, { name: "env.guest", pin: guest.pin });
  assert.deepEqual([created.placement, created.backend, created.requires, created.cpus, created.memoryMiB], ["fleet", "wasm", ["wasm"], 1, 256]);
  assert.equal(created.source, undefined);
  assert.deepEqual(rows.get("project-task").task, { name: "env.project", pin: project.pin });
  assert.equal(rows.get("project-task").source.kind, "live");
  await assert.rejects(readFile(marker), { code: "ENOENT" });
});
