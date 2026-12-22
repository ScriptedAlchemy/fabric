// A provider updated while its guests run: the new build takes the machine's work at once and the old one keeps only its jobs.
import "./private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { requestControl } from "../packages/cli/src/control-socket.ts";
import { mainModule as bin } from "../packages/cli/src/build-dir.ts";
import { handOver } from "../packages/cli/src/service.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";
import { managedProviderFixture, previewVersion } from "./managed-provider-fixture.mjs";

const options = { skip: unixSocketUnavailable || needsFederationBuild, timeout: 300_000 };
const shaA = "a".repeat(40), shaB = "b".repeat(40), shaC = "c".repeat(40);

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function until(t, check) {
  while (!await check()) await delay(50, undefined, { signal: t.signal });
}

async function running(home) {
  const response = await requestControl(home, { method: "GET", path: "/version" });
  let text = "";
  for await (const chunk of response.setEncoding("utf8")) text += chunk;
  assert.equal(response.statusCode, 200, text);
  return JSON.parse(text);
}

/** A guest that says it started, then prints what it reads and exits 7. */
async function guest(fleet, cleanup) {
  const child = spawn(process.execPath, [bin, "run", "--on", "member", "--no-project", "--cpus", "1", "--memory-mib", "256",
    "--stdin", "--", "sh", "-c", 'echo started; read line; echo "read $line"; exit 7'], { env: fleet.seedEnv });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const done = once(child, "close").then(([code]) => ({ code, stdout, stderr }));
  cleanup.defer(async () => { child.kill("SIGKILL"); await done; });
  await Promise.race([once(child.stdout, "data"), done.then(result => assert.fail(`the guest ended early: ${JSON.stringify(result)}`))]);
  return { child, done, finish(line) { child.stdin.end(`${line}\n`); return done; } };
}

const quick = (fleet, text) => fleet.fabric(["run", "--on", "member", "--no-project", "--cpus", "1", "--memory-mib", "256", "--", "echo", text]).done;

/** Opens a fresh connection to the provider's port over and over. Every one must be answered. */
function knock(url) {
  const failures = [];
  let answered = 0, slowest = 0, stopped = false;
  const finished = (async () => {
    while (!stopped) {
      const began = performance.now();
      await new Promise(resolve => request(new URL("/v1/nothing", url), { rejectUnauthorized: false, agent: false }, response => {
        response.resume().once("end", () => { answered++; resolve(); });
      }).once("error", error => { failures.push(error.message); resolve(); }).end());
      slowest = Math.max(slowest, performance.now() - began);
      await delay(5);
    }
  })();
  return async () => { stopped = true; await finished; return { answered, failures, slowest }; };
}

test("an update keeps a running guest while the new build takes new work", options, async t => {
  const fleet = await managedProviderFixture(t);
  await using cleanup = new AsyncDisposableStack();
  const { installDir } = await fleet.installMember(shaA);
  const before = await running(fleet.memberHome);
  const [{ url }] = JSON.parse(await readFile(join(fleet.seedHome, "authority.json"), "utf8")).accepted;
  const slots = (await fleet.memberVersion(previewVersion(shaA))).slots;

  const kept = await guest(fleet, cleanup);
  const shared = join(fleet.root, "shared");
  await mkdir(shared);
  const share = fleet.fabric(["share", shared, "--as", "kept"], fleet.memberHome);
  cleanup.defer(async () => { share.child.kill("SIGTERM"); await share.done; });
  await until(t, () => share.output().stdout.includes("Mount grants"));

  await fleet.release(shaB);
  const stop = knock(url);
  const updated = await fleet.fabric(["fleet", "update", shaB, "--providers", "member"]).done;
  const knocks = await stop();
  assert.equal(updated.code, 0, `${updated.stdout}\n${updated.stderr}`);
  assert.equal(updated.stdout, `member  updated ${previewVersion(shaA)} -> ${previewVersion(shaB)}\n`);
  assert.deepEqual(knocks.failures, []);
  t.diagnostic(`${knocks.answered} fresh connections answered during the update, none refused, slowest ${Math.round(knocks.slowest)} ms`);

  const after = await running(fleet.memberHome);
  assert.equal(after.version, previewVersion(shaB));
  assert.notEqual(after.pid, before.pid);
  assert.ok(alive(before.pid), "the replaced build runs beside the new one");
  assert.equal(JSON.parse(await readFile(join(installDir, "app/node_modules/@fabric/cli/package.json"), "utf8")).version, previewVersion(shaB));

  // The guest of the replaced build counts against the machine, and the new build admits beside it.
  const member = await fleet.memberVersion(previewVersion(shaB));
  assert.equal(member.freeSlots, slots - 1);
  const fresh = await quick(fleet, "from the new build");
  assert.equal(fresh.code, 0, fresh.stderr);
  assert.equal(fresh.stdout, "from the new build\n");
  assert.equal(kept.child.exitCode, null);

  const result = await kept.finish("through the update");
  assert.deepEqual([result.code, result.stdout], [7, "started\nread through the update\n"], result.stderr);
  assert.ok(alive(before.pid), "an export that is still shared keeps the replaced build");
  const unshared = await fleet.fabric(["unshare", "kept"], fleet.memberHome).done;
  assert.equal(unshared.code, 0, unshared.stderr);
  await until(t, () => !alive(before.pid));
  await until(t, async () => (await readdir(join(fleet.memberHome, "builds"))).length === 1);
  assert.equal((await running(fleet.memberHome)).pid, after.pid);
  assert.equal(existsSync(join(fleet.memberHome, `old-${before.pid}.sock`)), false);
  assert.equal((await fleet.memberVersion(previewVersion(shaB))).freeSlots, slots);
});

test("a replaced build that never finishes is ended at the limit", options, async t => {
  const fleet = await managedProviderFixture(t);
  await using cleanup = new AsyncDisposableStack();
  await fleet.installMember(shaA);
  const before = await running(fleet.memberHome);
  const stuck = await guest(fleet, cleanup);
  const next = await handOver(fleet.memberHome, 1_000);
  assert.notEqual(next.pid, before.pid);
  const ended = await stuck.done;
  assert.notEqual(ended.code, 0);
  assert.notEqual(ended.code, 7);
  assert.match(ended.stderr, /shutting down|killed|lost/i);
  await until(t, () => !alive(before.pid));
  assert.equal((await running(fleet.memberHome)).pid, next.pid);
  assert.equal((await quick(fleet, "still here")).stdout, "still here\n");
});

test("a new build that crashes at start leaves the old one serving with its guest", options, async t => {
  const fleet = await managedProviderFixture(t);
  await using cleanup = new AsyncDisposableStack();
  const { installDir } = await fleet.installMember(shaA);
  const before = await running(fleet.memberHome);
  const kept = await guest(fleet, cleanup);

  await fleet.release(shaB, { crashes: "at start" });
  const failed = await fleet.fabric(["fleet", "update", shaB, "--providers", "member"]).done;
  assert.equal(failed.code, 1, failed.stderr);
  assert.match(failed.stdout, /^member {2}rolled-back .* {2}The new build did not start: it exited with 3\./);
  assert.deepEqual(await running(fleet.memberHome), before);
  assert.equal(JSON.parse(await readFile(join(installDir, "app/node_modules/@fabric/cli/package.json"), "utf8")).version, previewVersion(shaA));
  assert.equal((await quick(fleet, "after the crash")).stdout, "after the crash\n");

  // This one takes the sockets first, so the old build has to take them back.
  await fleet.release(shaC, { crashes: "after listening" });
  const late = await fleet.fabric(["fleet", "update", shaC, "--providers", "member"]).done;
  assert.equal(late.code, 1, late.stderr);
  assert.match(late.stdout, /^member {2}rolled-back .* {2}The new build did not start: it exited with 4\./);
  assert.deepEqual(await running(fleet.memberHome), before);
  assert.equal((await quick(fleet, "after the second crash")).stdout, "after the second crash\n");

  const result = await kept.finish("through both crashes");
  assert.deepEqual([result.code, result.stdout], [7, "started\nread through both crashes\n"], result.stderr);
});

for (const held of [true, false]) {
  test(`a new build that dies soon after it took over gives the provider back to ${held ? "an old one with a guest" : "an idle old one"}`, options, async t => {
    await using cleanup = new AsyncDisposableStack();
    const fleet = await managedProviderFixture(t);
    const { installDir } = await fleet.installMember(shaA);
    const before = await running(fleet.memberHome);
    const kept = held ? await guest(fleet, cleanup) : undefined;
    await fleet.release(shaB, { crashes: "after serving" });
    const failed = await fleet.fabric(["fleet", "update", shaB, "--providers", "member"]).done;
    assert.equal(failed.code, 1, failed.stderr);
    assert.match(failed.stdout, /^member {2}rolled-back .* {2}The new build stopped soon after it took over\./);
    assert.deepEqual(await running(fleet.memberHome), before);
    assert.equal(JSON.parse(await readFile(join(installDir, "app/node_modules/@fabric/cli/package.json"), "utf8")).version, previewVersion(shaA));
    assert.equal((await quick(fleet, "old build")).stdout, "old build\n");
    const log = await readFile(join(fleet.state, "provider.log"), "utf8");
    assert.equal(log.match(/The provider exited with 5/g)?.length, 1, log);
    if (kept) assert.equal((await kept.finish("through it")).stdout, "started\nread through it\n");
    if (kept) return;
    // The build that took back the provider can still be updated.
    await fleet.release(shaC);
    const next = await fleet.fabric(["fleet", "update", shaC, "--providers", "member"]).done;
    assert.equal(next.code, 0, `${next.stdout}\n${next.stderr}`);
    await until(t, () => !alive(before.pid));
  });
}

test("a service whose record reaches its installation through a link and names another Node hands over, and a broken record costs nothing", options, async t => {
  const fleet = await managedProviderFixture(t);
  const { installDir, record } = await fleet.installMember(shaA);
  const before = await running(fleet.memberHome);
  const link = join(fleet.root, "linked-cli");
  await symlink(join(installDir, "app", "node_modules", "@fabric", "cli"), link);
  const linked = { ...record, execPath: process.execPath, cli: join(link, "dist", "cli", "main.mjs") };
  const save = next => writeFile(fleet.layout.recordPath, JSON.stringify(next));

  await save(linked);
  const next = await handOver(fleet.memberHome);
  assert.notEqual(next.pid, before.pid);
  // Run from the link, an update would swap the files under the build. Whether a wrong path resolves at all depends on
  // how deep the home and the installation lie, so check where the build runs.
  const { stdout: command } = spawnSync("ps", ["-ww", "-o", "args=", "-p", String(next.pid)], { encoding: "utf8" });
  assert.ok(command.startsWith(`${process.execPath} ${join(fleet.memberHome, "builds")}/`), command);
  assert.equal((await quick(fleet, "linked")).stdout, "linked\n");

  for (const broken of [{ execPath: join(fleet.root, "no-node") }, { cli: join(fleet.root, "no-cli.mjs") }]) {
    await save({ ...linked, ...broken });
    await assert.rejects(handOver(fleet.memberHome), /The new build did not start/);
    assert.equal((await running(fleet.memberHome)).pid, next.pid);
    assert.equal((await quick(fleet, "still serving")).stdout, "still serving\n");
  }
});

test("a service stopped while its first build prepares ends that build", { skip: options.skip, timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-service-stop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = join(root, "slow.mjs"), record = join(root, "service.json");
  await writeFile(cli, 'console.log("preparing " + process.pid); setInterval(() => {}, 1000);\n');
  await writeFile(record, JSON.stringify({ schema: 1, command: "up", args: ["--listen", "127.0.0.1:0"], home: join(root, "home"), cwd: root,
    execPath: process.execPath, cli, logPath: join(root, "log") }));
  const service = spawn(process.execPath, [bin, "service", "run", "--record", record], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => service.kill("SIGKILL"));
  const exited = once(service, "exit");
  const [line] = await once(service.stdout.setEncoding("utf8"), "data");
  const build = Number(/^preparing (\d+)/.exec(line)[1]);
  // Only the service gets the signal, as launchd sends it.
  service.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  assert.equal(alive(build), false);
});
