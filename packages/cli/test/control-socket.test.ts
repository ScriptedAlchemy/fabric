import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { listenControl, listenTcp } from "../src/membership.ts";

test("a provider restarts over the control socket a crashed provider left behind", { skip: process.platform === "win32", timeout: 10_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "fabric-control-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "control.sock");
  const crashed = spawn(process.execPath, ["-e", `require("node:net").createServer().listen(${JSON.stringify(path)}); setInterval(() => {}, 1000)`]);
  while (!existsSync(path)) await delay(20);
  crashed.kill("SIGKILL");
  await once(crashed, "exit");
  assert.equal(existsSync(path), true);

  const restarted = createServer(socket => socket.end());
  await listenControl(restarted, path);
  t.after(() => restarted.close());

  const second = createServer();
  await assert.rejects(listenControl(second, path), /Another Fabric provider is running/);
  assert.equal(restarted.listening, true);
});

test("a remembered port another process took gives way to a fresh one", async t => {
  const holder = createServer();
  holder.listen(0, "127.0.0.1");
  await once(holder, "listening");
  t.after(() => holder.close());
  const taken = (holder.address() as { port: number }).port;
  const strict = createServer();
  await assert.rejects(listenTcp(strict, "127.0.0.1", taken, false), /EADDRINUSE/);
  const flexible = createServer();
  await listenTcp(flexible, "127.0.0.1", taken, true);
  t.after(() => flexible.close());
  assert.notEqual((flexible.address() as { port: number }).port, taken);
});
