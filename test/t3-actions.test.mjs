import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { environmentName } from "../packages/cli/src/environment-store.ts";

const root = new URL("../", import.meta.url);
const guide = readFileSync(new URL("docs/operators/t3-code.md", root), "utf8");
const files = {
  "t3.json": JSON.parse(readFileSync(new URL("t3.json", root), "utf8")),
  "the guide's example": JSON.parse(/```json\n([\s\S]*?)```/.exec(guide)[1]),
};

// What T3 Code accepts in t3.json, from packages/contracts/src/t3ProjectFile.ts in T3 Code.
const topLevel = new Set(["$schema", "iconPath", "defaultThreadEnvMode", "worktreeSubmodules", "ignoreRepositories",
  "worktreeLayout", "worktreeSparsePatternsPath", "scripts"]);
const scriptFields = new Set(["name", "command", "icon", "runOnWorktreeCreate", "runOnSettle", "stopOnSettle", "async",
  "previewUrl", "autoOpenPreview"]);
const icons = new Set(["play", "test", "lint", "configure", "build", "debug"]);
const automatic = ["runOnWorktreeCreate", "runOnSettle", "stopOnSettle", "async", "previewUrl", "autoOpenPreview"];
const names = ["Fabric setup", "Fabric shell", "Fabric check", "Fabric status", "Fabric stop"];

function scratch(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "fabric-t3-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Installs a `fabric` at `path` that appends its arguments to `log`. */
function stub(path, log) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n`);
  chmodSync(path, 0o755);
}

/** Runs an action as a T3 terminal does, through a shell at `cwd`, and returns the Fabric calls it made. */
function run(file, name, cwd, setup) {
  const log = join(cwd, "..", `${name.replace(/\W/g, "")}-${process.hrtime.bigint()}.log`);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...setup(log) };
  const { command } = file.scripts.find(script => script.name === name);
  const result = spawnSync("/bin/sh", ["-c", command], { cwd, env, encoding: "utf8" });
  assert.equal(result.status, 0, `${name}: ${result.stderr}`);
  return { calls: readFileSync(log, "utf8").trim().split("\n"), stdout: result.stdout };
}

for (const [label, file] of Object.entries(files)) {
  test(`${label} declares only fields T3 Code accepts, and only the setup action runs on its own`, () => {
    for (const key of Object.keys(file)) assert.ok(topLevel.has(key), `unknown top-level field ${key}`);
    assert.equal(file.$schema, "https://t3.codes/schema/t3.json");
    assert.ok(file.scripts.length > 0 && file.scripts.length <= 50);
    assert.equal(new Set(file.scripts.map(script => script.name.toLowerCase())).size, file.scripts.length);
    for (const script of file.scripts) {
      for (const key of Object.keys(script)) assert.ok(scriptFields.has(key), `${script.name}: unknown field ${key}`);
      for (const key of ["name", "command"]) assert.ok(script[key] && script[key].trim() === script[key], `${script.name}: ${key}`);
      assert.ok(icons.has(script.icon), `${script.name}: icon ${script.icon}`);
      if (script.name === "Fabric setup") continue;
      for (const key of automatic) assert.equal(script[key], undefined, `${script.name} sets ${key}`);
    }
    assert.deepEqual(file.scripts.map(script => script.name), names);
    // T3 Code runs the first action with runOnWorktreeCreate, and async false holds the agent until it exits.
    assert.deepEqual(file.scripts.filter(script => script.runOnWorktreeCreate), [file.scripts[0]]);
    const { name, command, ...setup } = file.scripts[0];
    assert.deepEqual(setup, { icon: "configure", runOnWorktreeCreate: true, async: false });
  });

  test(`every action in ${label} names one environment per checkout, and reopening rejoins it`, t => {
    const base = scratch(t);
    const checkout = join(base, "My App.v2");
    mkdirSync(checkout);
    const fabric = join(base, "bin", "fabric");
    const withStub = log => { stub(fabric, log); return { FABRIC: fabric }; };

    const [open] = run(file, "Fabric shell", checkout, withStub).calls;
    const [, name, options] = /^dev (\S+) (.*)$/.exec(open);
    assert.equal(environmentName(name), name);
    assert.match(name, /^t3-my-app-v2-\d+$/);
    assert.deepEqual(run(file, "Fabric shell", checkout, withStub).calls, [open]);
    assert.doesNotMatch(options, /--setup|--image/);
    const setup = run(file, "Fabric setup", checkout, withStub).calls;
    assert.deepEqual(setup, [`dev ${name} --setup ${options}`], "setup saves the options the shell reopens with");
    assert.deepEqual(run(file, "Fabric setup", checkout, withStub).calls, setup);

    const [check] = run(file, "Fabric check", checkout, withStub).calls;
    assert.ok(check.startsWith(`env check ${name} -- `), check);
    const status = run(file, "Fabric status", checkout, withStub);
    assert.deepEqual(status.calls, ["env list", "status"]);
    assert.ok(status.stdout.includes(`fabric environment ${name}\n`), status.stdout);
    assert.deepEqual(run(file, "Fabric stop", checkout, withStub).calls, [`env stop ${name}`]);

    const twin = join(base, "other", "My App.v2");
    mkdirSync(twin, { recursive: true });
    assert.notEqual(run(file, "Fabric shell", twin, withStub).calls[0], open, "a checkout with the same folder name gets its own environment");

    const long = join(base, "a".repeat(80));
    mkdirSync(long);
    const [, longName] = /^env stop (\S+)$/.exec(run(file, "Fabric stop", long, withStub).calls[0]);
    assert.equal(environmentName(longName), longName);
  });
}

test("this repository's actions forward ports automatically, let Fabric pick the image and run the contract test", t => {
  const file = files["t3.json"];
  const base = scratch(t);
  const fabric = join(base, "fabric");
  const withStub = log => { stub(fabric, log); return { FABRIC: fabric }; };
  assert.match(run(file, "Fabric setup", base, withStub).calls[0], /^dev t3-\S+ --setup --forward auto --idle-timeout 30m$/);
  const [open] = run(file, "Fabric shell", base, withStub).calls;
  assert.match(open, /^dev t3-\S+ --forward auto --idle-timeout 30m$/);
  const [check] = run(file, "Fabric check", base, withStub).calls;
  assert.match(check, / -- node --test packages\/contract\/test\/peer\.test\.ts$/);
});

test("without FABRIC this repository's actions use the main checkout's build, also from a T3 worktree", t => {
  const file = files["t3.json"];
  const base = scratch(t);
  const project = join(base, "project");
  const worktree = join(base, "worktrees", "feature");
  mkdirSync(worktree, { recursive: true });
  const built = join(project, "node_modules", ".bin", "fabric");

  const asT3 = log => { stub(built, log); return { T3CODE_PROJECT_ROOT: project, T3CODE_WORKTREE_PATH: worktree }; };
  const fromWorktree = run(file, "Fabric stop", worktree, asT3);
  assert.match(fromWorktree.calls[0], /^env stop t3-feature-\d+$/);
  const [, name] = /^env stop (\S+)$/.exec(fromWorktree.calls[0]);
  assert.equal(run(file, "Fabric setup", worktree, asT3).calls[0], `dev ${name} --setup --forward auto --idle-timeout 30m`);
  assert.match(run(file, "Fabric stop", project, log => { stub(built, log); return {}; }).calls[0], /^env stop t3-project-\d+$/);
});

test("without FABRIC the guide's example runs fabric from the PATH and forwards the Vite port", t => {
  const file = files["the guide's example"];
  const base = scratch(t);
  const bin = join(base, "bin");
  const checkout = join(base, "web");
  mkdirSync(checkout);
  const fromPath = log => { stub(join(bin, "fabric"), log); return { PATH: `${bin}:${process.env.PATH}` }; };
  assert.match(run(file, "Fabric setup", checkout, fromPath).calls[0], /^dev t3-web-\d+ --setup --forward 5173 --idle-timeout 30m$/);
  assert.match(run(file, "Fabric shell", checkout, fromPath).calls[0], /^dev t3-web-\d+ --forward 5173 --idle-timeout 30m$/);
});

test("the check action's test passes on plain Node in a copy with no installed packages", t => {
  const copy = scratch(t);
  for (const path of ["packages/contract/package.json", "packages/contract/src", "packages/contract/test", "test/fixtures/peer-frame-headers.txt", "test/private-home.mjs"]) {
    cpSync(new URL(path, root), join(copy, path), { recursive: true });
  }
  const result = spawnSync(process.execPath, ["--test", "packages/contract/test/peer.test.ts"], {
    cwd: copy, env: { PATH: process.env.PATH, HOME: process.env.HOME }, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /pass [1-9]/);
});
