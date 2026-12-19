import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { developmentProfile, projectConfig } from "../src/project-profile.ts";

async function projectDirectory(t, files = {}) {
  const root = await mkdtemp(join(tmpdir(), "fabric-dev-profile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "project");
  await mkdir(directory);
  for (const [file, content] of Object.entries(files)) await writeFile(join(directory, file), content);
  return { directory, root };
}

test("dev keeps the stock guest with no complete project signal", async t => {
  const { directory } = await projectDirectory(t);
  assert.deepEqual(await developmentProfile(directory, undefined), {});
  for (const [file, content] of Object.entries({ "Cargo.toml": "", "go.mod": "", "requirements.txt": "", "package.json": "{}" })) {
    await writeFile(join(directory, file), content);
  }
  assert.deepEqual(await developmentProfile(directory, undefined), {});
});

for (const [name, files, expected] of [
  ["npm", { "package.json": "{}", "package-lock.json": "{}", "npm-shrinkwrap.json": "{}" }, {
    tool: "npm", image: "node:24-bookworm", prepare: ["npm", "ci"],
  }],
  ["pnpm", { "package.json": "{}", "pnpm-lock.yaml": "" }, {
    tool: "pnpm", image: "node:24-bookworm", prepare: ["corepack", "pnpm", "install", "--frozen-lockfile"],
  }],
  ["Yarn Classic", { "package.json": "{}", "yarn.lock": "" }, {
    tool: "yarn", image: "node:24-bookworm", prepare: ["corepack", "yarn", "install", "--frozen-lockfile"],
  }],
  ["Bun", { "package.json": "{}", "bun.lockb": "" }, {
    tool: "bun", image: "oven/bun:1", prepare: ["bun", "install", "--frozen-lockfile"],
  }],
  ["Python", { "pyproject.toml": "", "requirements.txt": "" }, {
    tool: "python3", image: "python:3.13-bookworm",
    prepare: ["python3", "-m", "pip", "install", "--target", "/workspace/.fabric-python", "-r", "requirements.txt"],
  }],
  ["Cargo", { "Cargo.toml": "", "Cargo.lock": "" }, {
    tool: "cargo", image: "rust:1-bookworm", prepare: ["cargo", "fetch", "--locked"],
  }],
  ["Go", { "go.mod": "", "go.sum": "" }, {
    tool: "go", image: "golang:1-bookworm", prepare: ["go", "mod", "download"],
  }],
]) {
  test(`the dev profile resolves ${name} from its manifest and lockfiles`, async t => {
    const { directory } = await projectDirectory(t, files);
    assert.deepEqual(await developmentProfile(directory, undefined), expected);
  });
}

test("competing package managers or languages need a stronger signal", async t => {
  const { directory } = await projectDirectory(t, { "package.json": "{}", "package-lock.json": "{}", "pnpm-lock.yaml": "" });
  assert.deepEqual(await developmentProfile(directory, undefined), {});
  await writeFile(join(directory, "Cargo.toml"), "");
  await writeFile(join(directory, "Cargo.lock"), "");
  assert.deepEqual(await developmentProfile(directory, undefined), {});
  await rm(join(directory, "pnpm-lock.yaml"));
  assert.deepEqual(await developmentProfile(directory, undefined), {});
  await writeFile(join(directory, "package.json"), '{"packageManager":"yarn@4.12.0"}');
  assert.deepEqual(await developmentProfile(directory, undefined), { tool: "yarn", image: "node:24-bookworm" });
  await writeFile(join(directory, "yarn.lock"), "");
  assert.deepEqual(await developmentProfile(directory, undefined), {
    tool: "yarn", image: "node:24-bookworm", prepare: ["corepack", "yarn", "install", "--immutable"],
  });
});

test("an explicit image and preparation command override development inference", async t => {
  const { directory } = await projectDirectory(t, { "package.json": "{}", "pnpm-lock.yaml": "" });
  const inferred = await developmentProfile(directory, undefined);
  assert.deepEqual(await developmentProfile(directory, { image: inferred.image }), inferred);
  const path = join(directory, "fabric.ts");
  await writeFile(path, 'export const project = { image: "example:tools" };');
  assert.deepEqual(await developmentProfile(directory, await projectConfig(directory)), {
    tool: "pnpm", image: "example:tools", prepare: ["pnpm", "install", "--frozen-lockfile"],
  });
  await writeFile(path, `
    import "./must-not-be-loaded.js";
    export const project = { image: "example:tools", prepare: ["sh", "setup.sh"] };
    throw new Error("fabric.ts ran");
  `);
  await writeFile(join(directory, "package.json"), "malformed");
  assert.deepEqual(await developmentProfile(directory, await projectConfig(directory)), {
    tool: "sh", image: "example:tools", prepare: ["sh", "setup.sh"],
  });
});

test("development inference never follows linked manifests or lockfiles", async t => {
  const { directory, root } = await projectDirectory(t, { "Cargo.toml": "" });
  const outside = join(root, "outside");
  await writeFile(outside, '{"packageManager":"bun@1.0.0"}');
  await symlink(outside, join(directory, "Cargo.lock"));
  assert.deepEqual(await developmentProfile(directory, undefined), {});
  await symlink(outside, join(directory, "package.json"));
  await assert.rejects(developmentProfile(directory, undefined), /Cannot open package.json/);
});

test("inference plans a frozen install without executing lifecycle code or writing files", async t => {
  const { directory } = await projectDirectory(t, {
    "package.json": JSON.stringify({ scripts: { preinstall: "touch lifecycle-ran" } }),
    "package-lock.json": "{}",
  });
  const { prepare } = await developmentProfile(directory, await projectConfig(directory));
  assert.deepEqual(prepare, ["npm", "ci"]);
  assert.deepEqual((await readdir(directory)).sort(), ["package-lock.json", "package.json"]);
});
