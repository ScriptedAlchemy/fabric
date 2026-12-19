import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listenControl } from "../src/control-socket.ts";
import { localControl } from "../src/enrollment.ts";
import { listenTcp } from "../src/membership.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";

function assertNoOpenHomeDescriptors(home: string) {
  if (process.platform !== "linux") return;
  for (const fd of readdirSync("/proc/self/fd")) {
    let target;
    try { target = readlinkSync(`/proc/self/fd/${fd}`); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
    assert.notEqual(target, home, `descriptor ${fd} still holds ${home}`);
  }
}

test("a provider restarts over the control socket a crashed provider left behind", { skip: unixSocketUnavailable, timeout: 10_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "fabric-control-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const home = process.platform === "linux" ? join(directory, ...Array<string>(5).fill("é".repeat(65))) : directory;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = join(home, "control.sock");
  const crashed = spawn(process.execPath, ["-e", `
    const { openSync } = require("node:fs");
    const [home, path] = process.argv.slice(1);
    const address = process.platform === "linux" ? "/proc/self/fd/" + openSync(home, "r") + "/control.sock" : path;
    require("node:net").createServer().listen(address, () => process.send("ready"));
  `, home, path], {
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
  assert.equal(lstatSync(path).isSocket(), true);
  crashed.kill("SIGKILL");
  await exited;
  assert.equal(existsSync(path), true);

  const candidates = [createServer(socket => socket.end()), createServer(socket => socket.end())];
  const attempts = await Promise.allSettled(candidates.map(server => listenControl(server, home)));
  try {
    assert.equal(attempts.filter(attempt => attempt.status === "fulfilled").length, 1);
    const second = createServer();
    await assert.rejects(listenControl(second, home), /Another Fabric provider is running/);
    assert.equal(candidates.filter(server => server.listening).length, 1);
    assert.equal(lstatSync(path).isSocket(), true);
  } finally {
    for (const attempt of attempts) if (attempt.status === "fulfilled") await attempt.value[Symbol.asyncDispose]();
  }

  assert.equal(existsSync(path), false);
  assertNoOpenHomeDescriptors(home);
});

test("a provider preserves regular files and symlinks at its control socket path", { skip: unixSocketUnavailable }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "fabric-control-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "control.sock");
  const server = createServer();
  t.after(() => server[Symbol.asyncDispose]());
  writeFileSync(path, "keep me");
  await assert.rejects(listenControl(server, directory), error => error instanceof Error && error.message.includes(path));
  assert.equal(readFileSync(path, "utf8"), "keep me");
  rmSync(path);
  symlinkSync("missing", path);
  await assert.rejects(listenControl(server, directory), error => error instanceof Error && error.message.includes(path));
  assert.equal(readlinkSync(path), "missing");
  assertNoOpenHomeDescriptors(directory);
});

test("control requests in one process stay with their selected homes", { skip: unixSocketUnavailable }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "fabric-control-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const names = ["first", "second"];
  const homes = names.map(name => join(directory, process.platform === "linux" ? name.repeat(30) : name));
  for (const [index, home] of homes.entries()) {
    mkdirSync(home, { mode: 0o700 });
    const server = createHttpServer((_request, response) => response.end(names.at(index)));
    const listener = await listenControl(server, home);
    t.after(() => listener[Symbol.asyncDispose]());
  }
  for (const [index, home] of [...homes, ...homes].entries()) {
    assert.equal(await localControl(home, "GET", "/", bytes => Buffer.from(bytes).toString()), names[index % names.length]);
  }
  const missingHome = join(directory, "missing-$&");
  await assert.rejects(localControl(missingHome, "GET", "/", () => null), { code: "ENOENT" });
  mkdirSync(missingHome, { mode: 0o700 });
  await assert.rejects(localControl(missingHome, "GET", "/", () => null), error =>
    error instanceof Error && "code" in error && error.code === "ENOENT" && error.message.includes(join(missingHome, "control.sock")));
  assertNoOpenHomeDescriptors(missingHome);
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
