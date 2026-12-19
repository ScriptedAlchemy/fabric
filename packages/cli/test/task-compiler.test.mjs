import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { sealRelease } from "@fabric/client/release/seal";
import { mainModule } from "../src/build-dir.ts";
import { compileTasks } from "../src/task-compiler.ts";

test("task builds leave a bare project untouched and produce a stable release from its dependencies", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-task-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "task project");
  await mkdir(project);
  for (const config of ["rspack.config.js", "rsbuild.config.mjs"]) {
    await writeFile(join(project, config), 'throw new Error("Project config ran");');
  }
  const helper = join(project, "helper.ts");
  await writeFile(helper, 'export const command: string = "echo";');
  await writeFile(join(project, "task.ts"), `
    import { command } from "./helper.js";
    export const task = { requires: ["arm"] };
    export const run = (args: string[]) => [command, ...args];
  `);
  await writeFile(join(project, "other.mjs"), 'export function run() { return ["uname"]; }');
  const before = await readdir(project);
  const entries = [["./task", join(project, "task.ts")], ["./other", join(project, "other.mjs")]];
  const build = async (stage, sources = entries) => {
    const directory = join(root, stage);
    await mkdir(directory, { recursive: true });
    const compiler = new URL("../src/task-compiler.ts", import.meta.url);
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
      import { compileTasks } from ${JSON.stringify(compiler.href)};
      await compileTasks(JSON.parse(process.argv[1]), process.argv[2]);
    `, JSON.stringify(Object.fromEntries(sources)), directory], { cwd: project });
    assert.equal(stdout, "");
    const mf = JSON.parse(await readFile(join(directory, "mf-manifest.json"), "utf8"));
    assert.deepEqual(mf.exposes.map(item => item.path).sort(), ["./other", "./task"]);
    const { digest, manifest } = await sealRelease(directory, {
      publisher: "SHA256:" + "7".repeat(64), kernels: [],
      capabilities: { task: { expose: "./task", contract: 1 }, other: { expose: "./other", contract: 1 } },
    });
    assert.ok(manifest.files.every(file => /\.(js|json)$/.test(file.path)));
    return digest;
  };
  const digest = await build("one");
  assert.equal(await build("nested/two", entries.toReversed()), digest);
  await writeFile(helper, 'export const command: string = "printf";');
  assert.notEqual(await build("three"), digest);
  assert.deepEqual(await readdir(project), before);
});

test("a missing import fails the task build with its module name", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-task-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "output");
  await mkdir(directory);
  const entry = join(root, "task.js");
  await writeFile(entry, 'export { run } from "./missing-command";');
  await assert.rejects(compileTasks({ "./task": entry }, directory), /missing-command/);
});

test("the CLI refuses computed requirements and duplicate tasks without evaluating author code", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-declaration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const build = (...paths) => promisify(execFile)(process.execPath, [mainModule, "build", ...paths], {
    cwd: root, env: { ...process.env, FABRIC_HOME: join(root, "state") },
  });
  const write = fields => writeFile(join(root, "fabric.ts"), `
    throw new Error("Task was evaluated");
    export const task = { name: "repo.test", ${fields} };
    export const run = () => ["true"];`);
  await write('requires: [process.env.ARCH]');
  await assert.rejects(build(), /static fields/);
  await write('execution: "workspace", requires: ["cuda"], files: "project"');
  await assert.rejects(build(), /cannot request files/);
  await write('requires: ["wasm"]');
  await assert.rejects(build("fabric.ts", "fabric.ts"), /Duplicate task name/);
  assert.deepEqual(await readdir(root), ["fabric.ts"]);
});
