import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { vitestDiscovery, vitestLaunch } from "../src/vitest-guest.ts";

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "fabric-vitest-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "an app's cwd");
  const bin = join(root, "bin");
  const scratch = join(root, "local scratch");
  await Promise.all([mkdir(join(cwd, "node_modules"), { recursive: true }), mkdir(bin), mkdir(scratch)]);
  const env = { ...process.env, PATH: [bin, process.env.PATH].join(":"),
    FIXTURE_SCRATCH: scratch, FABRIC_SPAN: "remote", FABRIC_SPAN_TARGET: "inherited", FABRIC_SPAN_COST: "cpu:10s" };
  const write = (path, content) => writeFile(join(cwd, path), content);
  const executable = (name, script) => writeFile(join(bin, name), script, { mode: 0o700 });
  const run = (body, input = "") => spawnSync("/bin/sh", ["-c", body], { cwd, env, input, encoding: "utf8" });
  return { root, cwd, scratch, write, executable, run };
}

test("discovery lists relative Vitest files and declines unsupported projects", async t => {
  const { cwd, write, run } = await fixture(t);
  await mkdir(join(cwd, "node_modules/vitest"));
  await write("package.json", JSON.stringify({ scripts: { test: "vitest run" } }));
  await write("node_modules/vitest/package.json", JSON.stringify({ version: "5.1.2" }));
  await write("node_modules/vitest/vitest.mjs", `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
assert.deepEqual(process.argv.slice(2), ["list", "--filesOnly", "--json", "--configLoader=native"]);
assert.equal(process.env.FABRIC_SPAN, "local");
assert.equal(process.env.FABRIC_SPAN_TARGET, undefined);
process.stdout.write(readFileSync("files.json", "utf8"));
console.error("Vitest diagnostic");
`);
  const list = files => write("files.json", JSON.stringify(files.map(file => ({ file, projectName: "unit" }))));
  const discover = () => {
    const result = run(vitestDiscovery());
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).map(([file]) => file);
  };

  await mkdir(join(cwd, "nested"));
  await write("a.test.ts", "a");
  await write("nested/b 'test'.ts", "b");
  await list([join(cwd, "a.test.ts"), join(cwd, "nested/b 'test'.ts")]);
  const expected = ["a.test.ts", "nested/b 'test'.ts"];
  assert.deepEqual(discover(), expected);

  await list([join(cwd, "a.test.ts"), join(cwd, "a.test.ts")]);
  assert.deepEqual(discover(), []);
  await list([join(cwd, "../outside.test.ts")]);
  assert.deepEqual(discover(), []);

  await list([join(cwd, "a.test.ts")]);
  await write("package.json", JSON.stringify({ scripts: { test: "vitest run", pretest: "exit 99" } }));
  assert.deepEqual(discover(), []);
  await write("package.json", JSON.stringify({ scripts: { test: "vitest run" } }));
  await write("node_modules/vitest/package.json", JSON.stringify({ version: "4.0.0" }));
  assert.deepEqual(discover(), []);
});

async function launchFixture(t) {
  const paths = await fixture(t);
  await paths.executable("mktemp", `#!/bin/sh
set -eu
[ "$1" = -d ]
case "$2" in /span-local/vitest.XXXXXXXX) ;; *) exit 90 ;; esac
shift
exec /usr/bin/mktemp -d "$FIXTURE_SCRATCH/\${1##*/}"
`);
  await paths.executable("corepack", `#!/bin/sh
[ "$1" = pnpm ] || exit 91
exec "$@"
`);
  await paths.executable("pnpm", `#!/bin/sh
exec node "$PWD/fixture.mjs" "$@"
`);
  await paths.write("fixture.mjs", `
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
assert.equal(process.env.FABRIC_SPAN, "local");
assert.equal(process.env.FABRIC_SPAN_TARGET, undefined);
assert.equal(process.env.FABRIC_SPAN_COST, undefined);
assert.equal(process.env.CI, "true");
assert.equal(process.env.pnpm_config_verify_deps_before_run, "false");
assert.equal(readFileSync(0, "utf8"), "");
const args = process.argv.slice(2);
const report = args.find(arg => arg.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);
if (args.includes("--copy")) {
  assert.equal(readFileSync("node_modules/link", "utf8"), "from parent");
  assert.equal(readFileSync("../sibling-fixture", "utf8"), "present");
  writeFileSync("private-only", "");
}
writeFileSync(report, JSON.stringify({ args, cwd: process.cwd(), tmpdir: process.env.TMPDIR }));
process.exit(Number(args.find(arg => arg.startsWith("exit="))?.slice(5) ?? 0));
`);
  return paths;
}

const read = async path => JSON.parse(await readFile(path, "utf8"));

test("isolated workers preserve arguments, use private scratch and finish after failures", async t => {
  const { cwd, root, scratch, run } = await launchFixture(t);
  const directory = join(root, "the reports' directory");
  const special = "file name ' $(exit 99).test.ts:3";
  const shards = [
    { target: "one's $(exit 98)", workers: 2, args: [special, "exit=7"] },
    { target: "two", workers: 1, args: ["--shard=2/2", "exit=9"] },
    { target: "three", workers: 3, args: ["--shard=1/2"] },
  ];
  const script = vitestLaunch(["pnpm", "test"], shards, directory, new Map());
  const result = run(script, "never forwarded");
  assert.equal(result.status, 7, result.stderr);
  const reports = await Promise.all(shards.map((_, i) => read(join(directory, i + ".json"))));
  for (const [i, report] of reports.entries()) {
    assert.equal(report.cwd, report.tmpdir + cwd);
    assert.ok(report.tmpdir.startsWith(scratch + "/"));
    assert.deepEqual(report.args, ["test", "--reporter=default", "--reporter=json",
      "--outputFile.json=" + join(directory, i + ".json"), "--includeTaskLocation", "--no-cache", "--no-fsModuleCache",
      "--configLoader=native", "--maxWorkers=" + shards[i].workers, "--update=none", ...shards[i].args]);
  }
  assert.equal(new Set(reports.map(report => report.tmpdir)).size, shards.length);
  assert.deepEqual(await readdir(scratch), []);
});

test("an immutable worker copies its cwd and resolves relative pnpm links", async t => {
  const { cwd, root, scratch, run } = await launchFixture(t);
  await writeFile(join(root, "sibling-fixture"), "present");
  await mkdir(join(root, "node_modules"));
  await writeFile(join(root, "node_modules", "parent-file"), "from parent");
  await symlink("../../node_modules/parent-file", join(cwd, "node_modules", "link"));
  const directory = join(root, "copy-reports");
  const result = run(vitestLaunch(["corepack", "pnpm", "test"], [{ target: "one", workers: 1, args: ["--copy"] }], directory, new Map()));
  assert.equal(result.status, 0, result.stderr);
  const report = await read(join(directory, "0.json"));
  assert.ok(report.cwd.startsWith(report.tmpdir + "/"));
  assert.ok(!(await readdir(cwd)).includes("private-only"));
  assert.deepEqual(await readdir(scratch), []);
});

test("a changed source in a private shard stops before pnpm", async t => {
  const { root, run, write } = await launchFixture(t);
  await write("changed.test.ts", "different");
  const directory = join(root, "changed");
  const result = run(vitestLaunch(["pnpm", "test"], [{ target: "one", workers: 1, args: [] }],
    directory, new Map([["changed.test.ts", "0".repeat(64)]])));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /sources changed after discovery/);
  assert.deepEqual(await readdir(directory), ["worker.sh"]);
});
