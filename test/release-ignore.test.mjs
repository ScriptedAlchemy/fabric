import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("Git ignores root release artifacts, not nested release sources or demo fixtures", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "fabric-release-ignore-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const excludes = join(cwd, "global-excludes");
  await writeFile(excludes, "");
  const git = (...args) => spawnSync("git", ["-c", `core.excludesFile=${excludes}`, ...args], { cwd, env, encoding: "utf8" });
  const init = git("init", "--quiet", "--template=");
  assert.equal(init.status, 0, init.stderr);
  await copyFile(new URL("../.gitignore", import.meta.url), join(cwd, ".gitignore"));
  const root = git("check-ignore", "--no-index", "--", "release/example.tgz");
  assert.equal(root.status, 0, root.stderr);
  assert.equal(root.stdout.trim(), "release/example.tgz");
  for (const path of ["packages/client/src/release/new-module.ts", "demos/consumer/release/new-fixture.json"]) {
    const nested = git("check-ignore", "--no-index", "--", path);
    assert.equal(nested.status, 1, `${nested.stderr}${nested.stdout}`);
  }
});
