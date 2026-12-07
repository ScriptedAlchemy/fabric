import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listenControl, listenTcp } from "../src/membership.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";

test("a provider restarts over the control socket a crashed provider left behind", { skip: unixSocketUnavailable, timeout: 10_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "fabric-control-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "control.sock");
  const crashed = spawn(process.execPath, ["-e", `require("node:net").createServer().listen(${JSON.stringify(path)}, () => process.send("ready"))`], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  crashed.stderr?.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const exited = once(crashed, "exit");
  t.after(async () => {
    if (crashed.exitCode === null && crashed.signalCode === null) crashed.kill("SIGKILL");
    await exited.catch(() => {});
  });
  await Promise.race([
    once(crashed, "message", { signal: t.signal }),
    exited.then(([code, signal]) => { throw new Error(`Socket provider exited before readiness (${code ?? signal}): ${stderr}`); }),
  ]);
  assert.equal(existsSync(path), true);
  crashed.kill("SIGKILL");
  await exited;
  assert.equal(existsSync(path), true);

  const restarted = createServer(socket => socket.end());
  t.after(() => restarted[Symbol.asyncDispose]());
  await listenControl(restarted, path);

  const second = createServer();
  t.after(() => second[Symbol.asyncDispose]());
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
