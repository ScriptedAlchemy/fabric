import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import test from "node:test";
import { promisify } from "node:util";
import { mainModule } from "../packages/cli/src/build-dir.ts";
import { lock } from "../packages/cli/src/environment-store.ts";
import { checkNative } from "../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { createFabric } from "../packages/cli/src/sdk.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";

const execute = promisify(execFile);
const built = unixSocketUnavailable || needsFederationBuild;
const native = await checkNative();

async function project(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "dev-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "input"), "original\n");
  return directory;
}

function cli(home, cwd) {
  return (...args) => execute(process.execPath, [mainModule, ...args], { cwd, env: { ...process.env, FABRIC_HOME: home } });
}

test("a live workspace owns no copy, detects replacement, and keeps its source on removal", async t => {
  const cwd = await project(t), home = await project(t);
  const run = cli(home, cwd);
  const path = join(home, "environments", "environment-dev");
  await run("env", "create", "dev", "--live", ".");
  assert.equal((await run("env", "path", "dev")).stdout.trim(), cwd);
  assert.ok(!(await readdir(path)).includes("workspace"));
  await mkdir(join(cwd, "child"));
  await assert.rejects(run("env", "create", "other", "--live", "child"), /overlaps live environment dev/);
  await assert.rejects(run("env", "snapshot", "dev", "copy"), /live directory/);
  await assert.rejects(run("dev", "dev", "--span"), /different placement/);
  await assert.rejects(cli(home, join(cwd, "child"))("dev", "dev"), /another workspace/);
  {
    using reader = lock(join(path, "checks.sqlite"), 0, "read");
    assert.ok(reader);
    await assert.rejects(run("env", "remove", "dev"), /still reading/);
  }
  const nested = join(cwd, "child");
  await symlink("elsewhere", join(nested, ".git"));
  await assert.rejects(cli(home, nested)("env", "create", "bad", "--live", "."), /overlaps/);
  const moved = cwd + "-moved";
  await rename(cwd, moved);
  t.after(() => rm(moved, { recursive: true, force: true }));
  await mkdir(cwd);
  await assert.rejects(run("env", "path", "dev"), /replaced/);
  await run("env", "remove", "dev");
  assert.equal(await readFile(join(moved, "input"), "utf8"), "original\n");
  await assert.rejects(cli(home, join(moved, "child"))("env", "create", "bad", "--live", "."), /external Git/);
});

test("dev reuses the two selected guests, targets an exact member and sees live edits", { skip: built }, async t => {
  const cwd = await project(t);
  await using fleet = await startLoopbackFleet(t.signal);
  await fleet.join("fleet-2");
  const run = cli(fleet.home, cwd);
  await writeFile(join(cwd, "fabric.ts"), `
    throw new Error("dev executed the project file");
    export const project = { cpus: 1, memoryMiB: 256, placement: { span: ["fleet-1", "fleet-2"] } };
  `);
  const boot = " /bin/cat /proc/sys/kernel/random/boot_id </dev/null";
  const both = "FABRIC_SPAN_TARGET=fleet-1" + boot + "; FABRIC_SPAN_TARGET=fleet-2" + boot;
  try {
    const first = await run("dev", "pair", "--placement", "project", "--backend", "wasm", "--", "sh", "-ec", both);
    const ids = first.stdout.trim().split("\n");
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1]);
    await using client = createFabric({ project: cwd, home: fleet.home });
    assert.deepEqual((await client.environments.list())[0].runningOn.toSorted(), ["fleet-1", "fleet-2"]);
    const [{ id }] = JSON.parse((await run("ps", "--json")).stdout);
    const { resources } = JSON.parse((await run("inspect", id)).stdout);
    assert.deepEqual(resources.filter(row => row.successfulProcesses > 0).map(row => row.provider).sort(), ["fleet-1", "fleet-2"]);
    await writeFile(join(cwd, "input"), "edit\n");
    const next = await run("dev", "pair", "--", "sh", "-ec", both + "; cat input > returned");
    assert.equal(next.stdout, first.stdout);
    assert.equal(await readFile(join(cwd, "returned"), "utf8"), "edit\n");
    await assert.rejects(run("env", "exec", "pair", "--", "sh", "-ec",
      "FABRIC_SPAN_TARGET=absent /bin/touch wrong </dev/null"), /absent/);
    assert.ok(!(await readdir(cwd)).includes("wrong"));
  } finally {
    await run("env", "stop", "pair");
  }
  assert.equal(JSON.parse((await run("env", "list", "--json")).stdout)[0].runningOn, undefined);
  await run("env", "remove", "pair");
  assert.equal(await readFile(join(cwd, "input"), "utf8"), "edit\n");
  const automatic = await run("dev", "--backend", "wasm", "--", "cat", "/proc/sys/kernel/random/boot_id");
  const [record] = JSON.parse((await run("env", "list", "--json")).stdout);
  assert.match(record.name, /^dev-.*-[a-f0-9]{9}$/);
  try {
    const again = await run("dev", "--", "cat", "/proc/sys/kernel/random/boot_id");
    assert.equal(again.stdout, automatic.stdout);
    assert.equal((await run("env", "path", record.name)).stdout.trim(), cwd);
  } finally {
    await run("env", "stop", record.name);
  }
});

test("a detached native check runs beside an open shell and drops writes, deletions and new files", {
  skip: built || (!native.available && native.reason),
}, async t => {
  const cwd = await project(t);
  await using fleet = await startLoopbackFleet(t.signal, ["--work-disk-mib", "256"]);
  await fleet.join("fleet-2");
  const run = cli(fleet.home, cwd);
  await using client = createFabric({ project: cwd, home: fleet.home });
  const env = await client.environments.create("edit", { live: ".", on: "fleet-1", cpus: 1, memoryMiB: 512 });
  const shell = spawn(process.execPath, [mainModule, "env", "shell", "edit"], {
    env: { ...process.env, FABRIC_HOME: fleet.home }, signal: t.signal,
  });
  const closed = once(shell, "close");
  const errors = text(shell.stderr);
  try {
    shell.stdin.write("echo original > remove; echo ready\n");
    const stream = shell.stdout.iterator({ destroyOnReturn: false });
    let output = "";
    for await (const bytes of stream) {
      output += bytes.toString();
      if (output.includes("ready\n")) break;
    }
    if (!output.includes("ready\n")) assert.fail(await errors);
    const check = await run("submit", "--check", "edit", "--on", "fleet-2", "--", "sh", "-ec",
      "cat input; echo changed > input; rm remove; touch added; cat input");
    const id = check.stdout.trim();
    const result = JSON.parse((await run("wait", "--json", id)).stdout);
    assert.equal(result.placement, "fleet-2");
    assert.equal(result.state, "succeeded");
    assert.equal((await run("logs", id)).stdout, "original\nchanged\n");
    assert.equal(await readFile(join(cwd, "input"), "utf8"), "original\n");
    const digest = createHash("sha256").update("original\n").digest("hex");
    const second = await env.check("sh", ["-ec", "test ! -e added; cat input remove"], {
      requires: ["native"], expect: ["input=" + digest],
    });
    assert.equal(second.exitCode, 0, second.diagnostics);
    assert.ok(second.id);
    assert.equal(second.stdout.toString(), "original\noriginal\n");
    assert.equal((await client.inspect(second.id)).verification.status, "verified");
    let outputSoFar = "";
    const probe = await env.check("sh", ["-ec", `
      rm remove
      test ! -e late
      echo observed
      while [ "$(cat input)" = original ]; do sleep .05; done
      test ! -e remove
      cat late
    `], {
      on: "fleet-2",
      async onStdout(bytes) {
        outputSoFar += bytes.toString();
        if (outputSoFar !== "observed\n") return;
        await writeFile(join(cwd, "late"), "found\n");
        await writeFile(join(cwd, "input"), "go\n");
      },
    });
    assert.equal(probe.exitCode, 0, probe.diagnostics);
    assert.equal(probe.stdout.toString(), "observed\nfound\n");
    shell.stdin.end("cat remove; exit\n");
    assert.equal(await text(shell.stdout), "original\n");
    assert.equal((await closed)[0], 0, await errors);
  } finally {
    shell.stdin.end();
    await env.stop();
    await closed;
  }
  await env.remove();
});
