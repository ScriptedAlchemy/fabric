import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { projectConfig } from "../src/project-profile.ts";

async function projectDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-project-declaration-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("reads static project settings from fabric.ts", async t => {
  const directory = await projectDirectory(t);
  await writeFile(join(directory, "fabric.ts"), `
    export const project = {
      image: "team:dev",
      cpus: 2,
      memoryMiB: 512,
      prepare: ["npm", "ci", "--offline"],
      placement: "fleet"
    };
  `);

  assert.deepEqual(await projectConfig(directory), {
    image: "team:dev",
    cpus: 2,
    memoryMiB: 512,
    prepare: ["npm", "ci", "--offline"],
    placement: "fleet",
  });
});

test("accepts a task-only fabric.ts as an empty project profile", async t => {
  const directory = await projectDirectory(t);
  await writeFile(join(directory, "fabric.ts"), `
    export const task = { name: "repo.test", requires: ["wasm"] };
    export const run = () => ["true"];
  `);

  assert.deepEqual(await projectConfig(directory), {});
});

test("a task cannot hide an indirect or computed project declaration", async t => {
  const directory = await projectDirectory(t);
  for (const invalid of [
    'export { defaults as project } from "./other";',
    'export * as project from "./other";',
    "export enum project { One }",
    "export namespace project { export const cpus = 2; }",
    "export const { project } = defaults;",
    "export function project() { return {}; }",
    "export let project = {};",
    "export const project = null;",
    "export const project = [];",
    "export const project = makeSettings();",
    'export const project = { ["cpus"]: 2 };',
    "export const project = { ...defaults };",
    "export const project = { placement: { on: process.env.HOST } };",
    'export const project = { placement: { on: "one", "on": "two" } };',
  ]) {
    await writeFile(join(directory, "fabric.ts"), `
      export const task = { name: "repo.test" };
      export function run() { return ["true"]; }
      ${invalid}
    `);
    await assert.rejects(projectConfig(directory), /export const project|static fields|repeats on/, invalid);
  }
});

test("reads a mixed declaration without loading imports or running top-level code", async t => {
  const directory = await projectDirectory(t);
  await writeFile(join(directory, "fabric.ts"), `
    import { missing } from "./does-not-exist.js";
    export type { project } from "./types.js";
    throw new Error("fabric.ts was evaluated");

    export const project = { image: "team:mixed", cpus: 1 } as const satisfies Settings;
    export const task = { name: "repo.mixed", requires: ["wasm"] };
    export const run = () => ["true"];
  `);

  assert.deepEqual(await projectConfig(directory), { image: "team:mixed", cpus: 1 });
});

test("rejects invalid UTF-8 in fabric.ts", async t => {
  const directory = await projectDirectory(t);
  await writeFile(join(directory, "fabric.ts"), Buffer.from([0x7b, 0xff, 0x7d]));

  await assert.rejects(projectConfig(directory), /fabric\.ts must contain UTF-8 text/);
});

test("rejects fabric.ts larger than 1 MiB", async t => {
  const directory = await projectDirectory(t);
  await writeFile(join(directory, "fabric.ts"), Buffer.concat([
    Buffer.from("export const project = {};\n"),
    Buffer.alloc(1024 * 1024, 0x20),
  ]));

  await assert.rejects(projectConfig(directory), /fabric\.ts must be a regular file up to 1 MiB/);
});

test("rejects a non-regular fabric.ts path", async t => {
  const directory = await projectDirectory(t);
  await mkdir(join(directory, "fabric.ts"));

  await assert.rejects(projectConfig(directory), /fabric\.ts must be a regular file up to 1 MiB/);
});
