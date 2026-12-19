import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { AsyncLocalStorage, createHook } from "node:async_hooks";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareContainerRoot } from "@fabric/guest/root-image";
import { tryRootBuildLock } from "../src/root-build-lock.ts";

const lockUrl = new URL("../src/root-build-lock.ts", import.meta.url).href;
const actor = `
  import { tryRootBuildLock } from ${JSON.stringify(lockUrl)};
  let lock;
  process.on("message", async command => {
    if (command === "try") {
      lock = await tryRootBuildLock(process.argv[1]);
      process.send(lock ? "acquired" : "busy");
    } else {
      lock[Symbol.dispose]();
      lock = undefined;
      process.send("released");
    }
  });
`;

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "fabric-build-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function contender(t, path) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", actor, path],
    { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const ended = once(child, "exit");
  t.after(async () => {
    child.kill();
    await ended;
  });
  return {
    child, ended,
    async ask(command) {
      const answer = Promise.race([
        once(child, "message").then(([reply]) => reply),
        ended.then(status => { throw new Error(`lock actor exited (${status})`); }),
      ]);
      child.send(command);
      return answer;
    },
  };
}

test("killing an owner lets only one contender reserve the same stable build inode", async t => {
  const dir = await scratch(t);
  const path = join(dir, "entry.build.lock");
  const holder = contender(t, path), a = contender(t, path), b = contender(t, path);
  assert.equal(await holder.ask("try"), "acquired");
  const inode = (await stat(path)).ino;
  assert.deepEqual(await Promise.all([a.ask("try"), b.ask("try")]), ["busy", "busy"]);
  holder.child.kill("SIGKILL");
  assert.deepEqual(await holder.ended, [null, "SIGKILL"]);
  const after = await Promise.all([a.ask("try"), b.ask("try")]);
  assert.deepEqual([...after].sort(), ["acquired", "busy"]);
  const [owner, waiting] = after[0] === "acquired" ? [a, b] : [b, a];
  // A later contender cannot reclaim the file from the live successor, and
  // one cache key does not serialize builders for any other key.
  assert.equal(await waiting.ask("try"), "busy");
  assert.equal(await tryRootBuildLock(path), undefined);
  using independent = await tryRootBuildLock(join(dir, "other.build.lock"));
  assert.ok(independent);
  assert.equal((await stat(path)).ino, inode);
  assert.equal(await owner.ask("release"), "released");
  assert.equal(await waiting.ask("try"), "acquired");
  assert.equal(await waiting.ask("release"), "released");
  assert.equal((await stat(path)).ino, inode);
});

test("a root builder wait is cancellable and a failed builder releases its key", async t => {
  const cacheDir = await scratch(t);
  const enter = Promise.withResolvers(), finish = Promise.withResolvers();
  const fail = new Error("sentinel export failure");
  const first = prepareContainerRoot("image", "linux/arm64", "image", async () => {
    enter.resolve();
    await finish.promise;
    throw fail;
  }, { cacheDir });
  const failed = assert.rejects(first, error => error === fail);
  t.after(() => finish.resolve());
  await enter.promise;
  // Contention on this process also uses independent SQLite connections.
  const [key] = (await readdir(cacheDir)).filter(name => name.endsWith(".build.lock"));
  assert.ok(key);
  assert.equal(await tryRootBuildLock(join(cacheDir, key)), undefined);
  const cancel = new AbortController();
  const stopped = new Error("cancelled lock wait");
  const context = new AsyncLocalStorage();
  const waiting = Promise.withResolvers();
  const hook = createHook({ init(_id, type) {
    if (type === "Timeout" && context.getStore() === cancel) waiting.resolve();
  } }).enable();
  t.after(() => hook.disable());
  const second = context.run(cancel, () => prepareContainerRoot("image", "linux/arm64", "image", () => assert.fail("second builder entered"),
    { cacheDir, signal: cancel.signal }));
  const cancelled = assert.rejects(second, error => error === stopped || error.cause === stopped);
  // Observe the retry timer's registration, then cancel while it is pending.
  // async_hooks avoids a wall-time guess or adding a production test hook.
  await Promise.race([waiting.promise, second.then(() => assert.fail("waiter resolved un-cancelled"))]);
  cancel.abort(stopped);
  await cancelled;
  finish.resolve();
  await failed;
  await assert.rejects(prepareContainerRoot("image", "linux/arm64", "image", () => Promise.reject(fail), { cacheDir }), error => error === fail);
});
