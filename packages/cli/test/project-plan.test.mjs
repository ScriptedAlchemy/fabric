import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { mainModule } from "../src/build-dir.ts";
import { resolveProjectProfile } from "../src/project-profile.ts";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "fabric-plan-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  await mkdir(cwd);
  const cli = (command, ...args) => spawnSync(process.execPath, [mainModule, command, "--dry-run", "--json", ...args], {
    cwd, encoding: "utf8", env: { ...process.env, FABRIC_HOME: join(root, "state"), PATH: "" },
  });
  function plan(command, ...args) {
    const result = cli(command, ...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { root, cwd, cli, plan };
}

test("a leading separator requires explicit project access and preserves program arguments", async t => {
  const { cli, plan, root } = await fixture(t);
  for (const placement of [[], ["--on", "beta"], ["--distributed"], ["--local"], ["--preset", "fleet"], ["--image", "custom:tools"], ["--root", "root.tar"]]) {
    const refused = cli("run", ...placement, "--", "npm", "test");
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /--project .*--no-project/);
    assert.equal(refused.stdout, "");
  }
  for (const access of [["--project", "."], ["--no-project"]]) {
    const args = ["npm", "test", "--", "--runInBand"];
    assert.deepEqual(plan("run", ...access, "--", ...args), plan("run", ...access, ...args));
  }
  assert.deepEqual(await readdir(root), ["project"]);
});

test("project plans select a toolchain without pulling images or executing project code", async t => {
  const { root, cwd, plan } = await fixture(t);
  for (const [tool, image] of [
    ["npm", "node:24-bookworm"], ["pnpm", "node:24-bookworm"], ["yarn", "node:24-bookworm"],
    ["bun", "oven/bun:1"], ["cargo", "rust:1-bookworm"], ["go", "golang:1-bookworm"],
    ["python3", "python:3.13-bookworm"], ["make", "buildpack-deps:bookworm"], ["sh", "stock Linux"],
  ]) {
    const preview = plan("run", tool, "test", "--secret-argument");
    assert.equal(preview.filesystem, image, tool);
    assert.equal(preview.program, tool);
    assert.equal(preview.network, "isolated");
    assert.doesNotMatch(JSON.stringify(preview), /secret-argument/);
  }
  assert.equal(plan("run", "--image", "custom:tools", "cargo", "build").filesystem, "custom:tools");
  assert.equal(plan("run", "--no-project", "cargo", "build").filesystem, "stock Linux");
  assert.equal(plan("run", "--preset", "portable", "--project", ".", "npm", "test").filesystem, "stock Linux");
  const install = plan("run", "--network", "direct", "npm", "install");
  assert.deepEqual([install.mode, install.network, install.filesystem], ["local", "direct", "node:24-bookworm"]);
  assert.equal(plan("run", "--network", "direct", "sh").mode, "portable");
  assert.deepEqual(await readdir(cwd), []);
  assert.deepEqual(await readdir(root), ["project"]);
});

test("prepare chooses the declared package manager or a unique lockfile and keeps its cache for later runs", async t => {
  const { cwd, plan } = await fixture(t);
  const prepare = () => resolveProjectProfile(cwd, ["node"], "prepare", false);
  await writeFile(join(cwd, "package.json"), "{}");
  await writeFile(join(cwd, "pnpm-lock.yaml"), "");
  const setup = await prepare();
  assert.deepEqual(setup.argv, ["corepack", "pnpm", "install", "--frozen-lockfile"]);
  assert.equal(plan("prepare", "node").program, "pnpm");
  const run = await resolveProjectProfile(cwd, ["pnpm", "build", "--", "--flag"], "run", false);
  assert.deepEqual(run.argv, ["corepack", "pnpm", "build", "--", "--flag"]);
  assert.equal(run.env.COREPACK_HOME, setup.env.COREPACK_HOME);
  assert.match(run.env.COREPACK_HOME, /^\/workspace\//);
  await writeFile(join(cwd, "package-lock.json"), "{}");
  await assert.rejects(prepare(), /Multiple lockfiles/);
  await writeFile(join(cwd, "package.json"), '{"packageManager":"npm@11.0.0"}');
  assert.deepEqual((await prepare()).argv, ["npm", "ci"]);
  assert.deepEqual((await resolveProjectProfile(cwd, ["pnpm", "test"], "run", true)).argv, ["pnpm", "test"]);
});

test("preparation uses locked Rust sources and a project-local Go module cache", async t => {
  const { cwd } = await fixture(t);
  for (const file of ["Cargo.toml", "Cargo.lock", "go.mod"]) await writeFile(join(cwd, file), "");
  for (const [tool, command, cache] of [
    ["go", ["go", "mod", "download"], "GOMODCACHE"],
    ["cargo", ["cargo", "fetch", "--locked"], "CARGO_HOME"],
  ]) {
    const setup = await resolveProjectProfile(cwd, [tool], "prepare", false);
    const run = await resolveProjectProfile(cwd, [tool, "build"], "run", false);
    assert.deepEqual(setup.argv, command);
    assert.match(setup.env[cache], /^\/workspace\//);
    assert.deepEqual(run.env, setup.env);
  }
});

test("project configuration refuses repeated keys, unsupported fields and links", async t => {
  const { cwd, root } = await fixture(t);
  const path = join(cwd, "fabric.json");
  const resolve = () => resolveProjectProfile(cwd, ["sh"], "run", false);
  for (const json of ['{"cpus":1,"cpus":2}', '{"prepare":[]}', '{"cpus":0}', '{"memoryMiB":63}', '{"image":"a b"}']) {
    await writeFile(path, json);
    await assert.rejects(resolve(), /fabric\.json/);
  }
  await rm(path);
  await writeFile(join(root, "outside"), '{"image":"outside"}');
  await symlink(join(root, "outside"), path);
  await assert.rejects(resolve(), /fabric\.json/);
});

test("project configuration is inert until prepare, and CLI resources override the project", async t => {
  const { cwd, plan, cli } = await fixture(t);
  await writeFile(join(cwd, "fabric.json"), JSON.stringify({
    image: "team:dev", cpus: 3, memoryMiB: 768, prepare: ["sh", "-ec", "touch private-preparation"],
  }));
  const run = plan("run", "--cpus", "2", "npm", "test");
  assert.equal(run.filesystem, "team:dev");
  assert.deepEqual(run.requested, { cpus: 2, memoryMiB: 768 });
  assert.equal(run.program, "npm");
  assert.equal(plan("run", "--image", "explicit:dev", "npm", "test").filesystem, "explicit:dev");
  const prepare = plan("prepare", "npm");
  assert.equal(prepare.program, "sh");
  assert.equal(prepare.network, "isolated");
  assert.equal(prepare.filesystem, "team:dev");
  assert.doesNotMatch(JSON.stringify([run, prepare]), /private-preparation/);
  assert.deepEqual(await readdir(cwd), ["fabric.json"]);
  await writeFile(join(cwd, "fabric.json"), '{"network":"direct"}');
  const refused = cli("run", "npm", "test");
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /fabric\.json/);
});
