import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { jobCommandLine } from "../src/live-launcher.ts";
import { projectConfig } from "../src/project-profile.ts";
import { findSetup, stageSetup } from "../src/project-setup.ts";

async function project(t, files) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-project-setup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(directory, name)), { recursive: true });
    await writeFile(join(directory, name), text);
  }
  return directory;
}

test("fabric.ts names a setup script and the files it depends on", async t => {
  const directory = await project(t, { "fabric.ts": 'export const project = { setup: { script: "ci/setup.sh", files: ["pnpm-lock.yaml", "packages/*/package.json"] } };' });
  assert.deepEqual((await projectConfig(directory)).setup, { script: "ci/setup.sh", files: ["pnpm-lock.yaml", "packages/*/package.json"] });
  await writeFile(join(directory, "fabric.ts"), 'export const project = { setup: { script: "setup.sh" } };');
  assert.deepEqual((await projectConfig(directory)).setup, { script: "setup.sh", files: [] });
  for (const invalid of ['"setup.sh"', "{}", '{ script: "../setup.sh" }', '{ script: "/setup.sh" }', '{ script: "a", files: ["../x"] }',
    '{ script: "a", files: [1] }', '{ script: "a", files: "b" }', '{ script: "a", run: "b" }']) {
    await writeFile(join(directory, "fabric.ts"), `export const project = { setup: ${invalid} };`);
    await assert.rejects(projectConfig(directory), /setup must be/, invalid);
  }
});

test("patterns match the project's own files, and one that matches nothing is refused", async t => {
  const directory = await project(t, { "ci/setup.sh": "", "Cargo.lock": "", "crates/a/Cargo.toml": "", "crates/b/deep/Cargo.toml": "",
    "node_modules/x/Cargo.toml": "", "crates/a/node_modules/y/Cargo.toml": "" });
  assert.deepEqual((await findSetup(directory, { script: "ci/setup.sh", files: ["**/Cargo.toml", "Cargo.lock", "ci/*"] })).files,
    ["Cargo.lock", "crates/a/Cargo.toml", "crates/b/deep/Cargo.toml"]);
  await assert.rejects(findSetup(directory, { script: "ci/setup.sh", files: ["yarn.lock"] }), /yarn\.lock, and no file/);
  await assert.rejects(findSetup(directory, { script: "ci/missing.sh", files: [] }), /ci\/missing\.sh, which is not a file/);
  await symlink("Cargo.lock", join(directory, "link"));
  await assert.rejects(findSetup(directory, { script: "link", files: [] }), /not a file/);
});

test("a staged setup keeps its files' contents and modes", async t => {
  const directory = await project(t, { "ci/setup.sh": "#!/bin/sh\n", "a/lock": "locked" });
  await chmod(join(directory, "ci/setup.sh"), 0o755);
  const to = join(await project(t, {}), "setup");
  await stageSetup(await findSetup(directory, { script: "ci/setup.sh", files: ["a/lock"] }), to);
  assert.equal(await readFile(join(to, "a/lock"), "utf8"), "locked");
  assert.equal((await stat(join(to, "ci/setup.sh"))).mode & 0o777, 0o755);
});

test("the launcher gets the setup, the root's digest and the network choice", () => {
  const line = jobCommandLine(["true"], { cwd: "/", cpus: 1, memoryMiB: 64, binds: [], isolated: true,
    setup: { directory: "/workspace/id/setup", base: "abc", script: "ci/setup.sh", files: ["it's", "b"] } });
  const words = execFileSync("/bin/sh", ["-c", `printf '%s\\n' ${line.trim()}`], { encoding: "utf8" }).trim().split("\n");
  const options = words.slice(1, words.indexOf("--"));
  assert.ok(options.includes("--isolated"));
  const value = name => options.flatMap((word, index) => word === name ? [options[index + 1]] : []);
  assert.deepEqual([value("--base"), value("--project"), value("--setup"), value("--setup-file")],
    [["abc"], ["/workspace/id/setup"], ["ci/setup.sh"], ["it's", "b"]]);
  assert.ok(!jobCommandLine(["true"], { cwd: "/", cpus: 1, memoryMiB: 64, binds: [] }).includes("--layers"));
});
