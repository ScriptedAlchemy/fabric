import assert from "node:assert/strict";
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
