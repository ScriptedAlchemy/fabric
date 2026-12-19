import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInWorkspace, terminationGraceMs } from "../src/workspace-provider.ts";

// The grace is a count of milliseconds, so the test drives it with mocked timers and never waits on the clock.
test("a cancelled process group that ignores SIGTERM is killed when the grace ends, and not before", {
  skip: process.platform === "win32",
}, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "fabric-grace-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const ready = Promise.withResolvers<void>();
  const controller = new AbortController();
  const output = { async send(_stream: "stdout" | "stderr", data: Buffer) { if (data.includes("ready")) ready.resolve(); } };
  const running = runInWorkspace({
    command: process.execPath,
    args: ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.stdout.write('ready');"],
  } as never, { cwd, signal: controller.signal, env: process.env, output });
  await ready.promise;

  t.mock.timers.enable({ apis: ["setTimeout"] });
  let settled = false;
  void running.then(() => { settled = true; }, () => { settled = true; });
  controller.abort();
  t.mock.timers.tick(terminationGraceMs - 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, "the process ignored SIGTERM and the grace has not ended");
  t.mock.timers.tick(1);
  t.mock.timers.reset();
  // The group ended by SIGKILL, and the result says so.
  assert.deepEqual(await running, { signal: "SIGKILL" });
});

test("the grace covers scheduling delay on a loaded host", () => {
  assert.ok(terminationGraceMs >= 5_000);
});


test("cancellation after the root exits still reports killing its output-holding descendant", {
  skip: process.platform === "win32",
}, async t => {
  const originalSpawn = childProcess.spawn;
  let rootExit: Promise<unknown[]> | undefined;
  t.mock.method(childProcess, "spawn", (...args: unknown[]) => {
    const child: ChildProcess = Reflect.apply(originalSpawn, childProcess, args);
    rootExit = once(child, "exit");
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const ready = Promise.withResolvers<void>();
  const controller = new AbortController();
  const descendant = "setInterval(() => {}, 1000); process.stdout.write('descendant ready');";
  const root = `const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: ['ignore', 1, 2] });
    child.once('spawn', () => process.exit(0));`;
  const running = runInWorkspace({ command: process.execPath, args: ["-e", root] } as never, {
    cwd: process.cwd(), signal: controller.signal, env: process.env,
    output: { async send(_stream, bytes) { if (bytes.includes("descendant ready")) ready.resolve(); } },
  });
  t.after(async () => { controller.abort(); await running.catch(() => {}); });
  await ready.promise;
  assert.ok(rootExit);
  assert.deepEqual(await rootExit, [0, null], "the root exited successfully before cancellation");
  controller.abort();
  assert.deepEqual(await running, { signal: "SIGTERM" });
});

// A group the kernel refuses holds the output pipes open, so the run must end on its own rather than wait for them.
test("a group signal the kernel refuses ends the run instead of waiting on pipes it cannot close", {
  skip: process.platform === "win32",
}, async t => {
  const originalSpawn = childProcess.spawn;
  let group: number | undefined;
  t.mock.method(childProcess, "spawn", (...args: unknown[]) => {
    const child: ChildProcess = Reflect.apply(originalSpawn, childProcess, args);
    group = child.pid;
    return child;
  });
  syncBuiltinESMExports();
  const ready = Promise.withResolvers<void>();
  const controller = new AbortController();
  const command = "process.stdout.write('ready'); setInterval(() => {}, 1000);";
  const running = runInWorkspace({ command: process.execPath, args: ["-e", command] } as never, {
    cwd: process.cwd(), signal: controller.signal, env: process.env,
    output: { async send(_stream: "stdout" | "stderr", data: Buffer) { if (data.includes("ready")) ready.resolve(); } },
  });
  await ready.promise;
  assert.ok(group, "the run spawned a group leader");

  // Refuse exactly the group signals this run sends. Keep the real kill, so this test can stop its own child after.
  const kill = process.kill.bind(process);
  let refusals = 0;
  t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    if (pid >= 0) return kill(pid, signal);
    refusals++;
    throw Object.assign(new Error("kill EPERM"), { code: "EPERM", errno: -1, syscall: "kill" });
  });
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    // The product code was denied, so this test ends the group it spawned. No other process is signalled.
    try { kill(-group!, "SIGKILL"); } catch { /* already gone */ }
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });

  controller.abort();
  const settled = assert.rejects(running, /refused to stop workspace process group/);
  t.mock.timers.tick(terminationGraceMs);
  await settled;
  // The stop, the escalation after the grace, and the cleanup in the run's own finally.
  assert.equal(refusals, 3, "every group signal was refused and none of them threw");
});
