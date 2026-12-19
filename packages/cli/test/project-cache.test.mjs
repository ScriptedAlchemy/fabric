import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ensureProjectCache, projectCacheEnv } from "../src/project-cache.ts";
import { projectConfig, resolveProjectProfile } from "../src/project-profile.ts";
import { UsageError } from "../src/usage.ts";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "fabric-project-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = async name => {
    const directory = join(root, name);
    await mkdir(directory);
    return directory;
  };
  return { root, project };
}

test("tool caches are opt-in and leave the default prepare environment unchanged", async t => {
  const { project } = await fixture(t);
  const cwd = await project("app");
  await writeFile(join(cwd, "package.json"), "{}");
  await writeFile(join(cwd, "pnpm-lock.yaml"), "");
  const before = await resolveProjectProfile(cwd, ["node"], "prepare", false);
  assert.equal(before.cache, undefined);
  assert.deepEqual(before.env, { COREPACK_HOME: "/workspace/.fabric-cache/corepack" });

  await writeFile(join(cwd, "fabric.ts"), "export const project = { cache: true } as const;");
  assert.deepEqual(await projectConfig(cwd), { cache: true });
  const enabled = await resolveProjectProfile(cwd, ["node"], "prepare", false);
  assert.equal(enabled.cache, true);
  assert.deepEqual(enabled.argv, before.argv);
  assert.equal(enabled.env, undefined);
  const python = await resolveProjectProfile(cwd, ["python3", "main.py"], "run", false);
  assert.deepEqual(python.env, { PYTHONPATH: "/workspace/.fabric-python" });
  assert.equal((await resolveProjectProfile(cwd, ["pnpm", "build"], "run", true)).cache, true);

  for (const value of ["false", '"yes"', "1", "null"]) {
    await writeFile(join(cwd, "fabric.ts"), `export const project = { cache: ${value} } as const;`);
    await assert.rejects(projectConfig(cwd), UsageError, value);
  }
  assert.deepEqual(await readdir(cwd), ["fabric.ts", "package.json", "pnpm-lock.yaml"]);
});

test("project placement accepts auto", async t => {
  const { project } = await fixture(t);
  const cwd = await project("app");
  await writeFile(join(cwd, "fabric.ts"), 'export const project = { placement: "auto" } as const;');
  assert.deepEqual(await projectConfig(cwd), { placement: "auto" });
});

test("cache paths stay under the project, separate platforms and survive lockfile edits", async t => {
  const { project } = await fixture(t);
  const cwd = await project("core");
  await writeFile(join(cwd, "package.json"), '{"packageManager":"pnpm@10.28.0"}');
  await writeFile(join(cwd, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  const arm = await projectCacheEnv(cwd, "linux/arm64");
  assert.equal(arm.npm_config_store_dir, "/workspace/.fabric-cache/linux-arm64/pnpm-store");
  assert.equal(arm.pnpm_config_cache_dir, "/workspace/.fabric-cache/linux-arm64/pnpm-cache");
  assert.equal(arm.npm_config_cache_dir, arm.pnpm_config_cache_dir);
  assert.equal(arm.pnpm_config_store_dir, arm.npm_config_store_dir);
  for (const name of ["COREPACK_HOME", "TURBO_CACHE_DIR", "CARGO_HOME", "GOMODCACHE", "npm_config_cache"]) {
    assert.match(arm[name], /^\/workspace\/\.fabric-cache\/linux-arm64\/[a-z]/, name);
  }
  const distinct = Object.entries(arm).filter(([name]) => !name.startsWith("pnpm_config_"));
  assert.equal(new Set(distinct.map(([, path]) => path)).size, distinct.length);

  const amd = await projectCacheEnv(cwd, "linux/amd64");
  assert.deepEqual(Object.keys(amd), Object.keys(arm));
  for (const [name, path] of Object.entries(amd)) assert.notEqual(path, arm[name], name);
  assert.equal((await projectCacheEnv(cwd, "linux/arm/v7")).CARGO_HOME, "/workspace/.fabric-cache/linux-arm-v7/cargo");

  await writeFile(join(cwd, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nimporters: {}\n");
  assert.deepEqual(await projectCacheEnv(cwd, "linux/arm64"), arm);

  const npm = await project("npm");
  await writeFile(join(npm, "package.json"), "{}");
  await writeFile(join(npm, "package-lock.json"), "{}");
  const plain = await projectCacheEnv(npm, "linux/arm64");
  assert.equal(plain.pnpm_config_cache_dir, undefined);
  assert.equal(plain.npm_config_store_dir, undefined);
  assert.equal(plain.pnpm_config_store_dir, undefined);
  await writeFile(join(npm, "pnpm-lock.yaml"), "");
  assert.equal((await projectCacheEnv(npm, "linux/arm64")).npm_config_store_dir, arm.npm_config_store_dir);
  await writeFile(join(npm, "package.json"), '{"packageManager":"npm@11.0.0"}');
  assert.equal((await projectCacheEnv(npm, "linux/arm64")).npm_config_store_dir, undefined);

  const rust = await project("rspack");
  await writeFile(join(rust, "Cargo.toml"), "");
  assert.equal((await projectCacheEnv(rust, "linux/arm64")).CARGO_HOME, arm.CARGO_HOME);

  for (const platform of ["linux/../../etc", "linux", "darwin/arm64", "linux/arm64/v8/x"]) {
    await assert.rejects(projectCacheEnv(cwd, platform), /Unsupported guest platform/);
  }
  assert.deepEqual(await readdir(cwd), ["package.json", "pnpm-lock.yaml"]);
});

test("the cache directory is private, hidden from Git and keeps existing files", async t => {
  const { project } = await fixture(t);
  const cwd = await project("repo");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const git = (...args) => spawnSync("git", args, { cwd, encoding: "utf8", env });
  assert.equal(git("init", "-q").status, 0);
  await ensureProjectCache(cwd);
  const cache = join(cwd, ".fabric-cache");
  assert.equal((await lstat(cache)).mode & 0o777, 0o700);
  await mkdir(join(cache, "linux-arm64", "turbo"), { recursive: true });
  await writeFile(join(cache, "linux-arm64", "turbo", "entry"), "x");
  assert.equal(git("status", "--porcelain", "--untracked-files=all").stdout, "");
  assert.match(await readFile(join(cache, "CACHEDIR.TAG"), "utf8"), /^Signature: 8a477f597d28d172789f06886806bc55\n/);

  await writeFile(join(cache, ".gitignore"), "*\n!keep\n");
  await ensureProjectCache(cwd);
  assert.equal(await readFile(join(cache, ".gitignore"), "utf8"), "*\n!keep\n");
  assert.equal(await readFile(join(cache, "linux-arm64", "turbo", "entry"), "utf8"), "x");
});

test("the cache directory refuses links that leave the project", async t => {
  const { root, project } = await fixture(t);
  const outside = await project("outside");
  const linked = await project("linked");
  await symlink(outside, join(linked, ".fabric-cache"));
  await assert.rejects(ensureProjectCache(linked), UsageError);
  await writeFile(join(await project("file"), ".fabric-cache"), "");
  await assert.rejects(ensureProjectCache(join(root, "file")), UsageError);

  const inner = await project("inner");
  await mkdir(join(inner, ".fabric-cache"));
  await symlink(join(outside, "ignore"), join(inner, ".fabric-cache", ".gitignore"));
  await ensureProjectCache(inner);
  assert.deepEqual(await readdir(outside), []);
});
