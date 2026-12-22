import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { active, EnvironmentOutcomeUnknown, guestSession, interruptedSession, recoverSession, requestEnvironment, serveEnvironment, stopSession } from "../src/environment-session.ts";
import { createEntry, entries, entryPath, reclaimStaging, removeTree, writeWorkspaceFile } from "../src/environment-store.ts";
import { history } from "../src/jobs.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";

test("environment control streams bytes, interrupts a disconnected command, and releases the workspace before stop returns", {
  skip: unixSocketUnavailable,
}, async t => {
  const root = await mkdtemp("/tmp/fabric-env-session-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = entryPath(root, "work");
  const { id } = await createEntry(path, "environment", {}, t.signal);
  const ready = Promise.withResolvers(), waiting = Promise.withResolvers(), cancelled = Promise.withResolvers();
  const controller = new AbortController();
  let closed = false, calls = 0;
  const serving = serveEnvironment(path, id, controller.signal, async () => ({
    async run(command, args, io) {
      calls++;
      assert.equal(io.cwd, "/workspace");
      if (command === "wait") {
        waiting.resolve();
        await once(io.signal, "abort");
        cancelled.resolve();
        throw io.signal.reason;
      }
      assert.equal(command, "bytes");
      assert.deepEqual(args, ["--", "two words"]);
      const input = await buffer(io.stdin);
      await io.onStdout(input);
      await io.onStderr(Buffer.from([0xff]));
      return { exitCode: 23, processes: [], signal: null };
    },
    async close() { closed = true; },
  }), ready.resolve);
  try {
    await Promise.race([ready.promise, serving]);
    assert.equal(active(path), true);
    const source = Buffer.alloc(180000, 0xfe);
    const output = [], errors = [];
    const sink = chunks => new Writable({ write(chunk, _, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
    using store = await history(root);
    const code = await store.track({ program: "bytes", placement: "local", reason: "environment", workload: "fixture" }, t.signal,
      job => requestEnvironment(path, id, "exec", job.signal, ["bytes", "--", "two words"], Readable.from([source]), sink(output), sink(errors), job));
    assert.equal(code, 23);
    const [job] = store.list();
    assert.equal(job.state, "failed");
    assert.equal(job.exitCode, 23);
    assert.deepEqual(Buffer.concat(output), source);
    assert.deepEqual(Buffer.concat(errors), Buffer.from([255]));
    const caller = new AbortController();
    const result = requestEnvironment(path, id, "exec", caller.signal, ["wait"]);
    await waiting.promise;
    caller.abort();
    await assert.rejects(result);
    await cancelled.promise;
    await assert.rejects(requestEnvironment(path, "stale-id", "exec", t.signal, ["bytes"]), /403/);
    await assert.rejects(requestEnvironment(path, id, "exec", t.signal, ["x".repeat(1024 * 1024)]), /exceeds 1 MiB/);
    await assert.rejects(requestEnvironment(path, id, "exec", t.signal, [""]), /guest command/);
    assert.equal(calls, 2);
    await requestEnvironment(path, id, "stop", t.signal);
    assert.ok(closed);
    assert.equal(active(path), false);
    await serving;
    await assert.rejects(stat(join(path, "session.sock")), { code: "ENOENT" });
  } finally {
    controller.abort();
    await serving;
  }
});

test("a returned Span error without a confirmed exit or launch refusal is an unknown outcome", {
  skip: unixSocketUnavailable,
}, async t => {
  const home = await mkdtemp("/tmp/fabric-env-result-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = entryPath(home, "build");
  const { id } = await createEntry(path, "environment", {}, t.signal);
  const ready = Promise.withResolvers();
  const stop = new AbortController();
  const serving = serveEnvironment(path, id, stop.signal, async () => ({
    async run(command) {
      return { exitCode: null, signal: null, processes: [], ...(command === "missing"
        ? { error: "command unavailable", neverStarted: true } : { error: "provider disappeared" }) };
    },
    async close() {},
  }), ready.resolve);
  try {
    await Promise.race([ready.promise, serving]);
    const errors = new PassThrough();
    const job = { update(fields) { Object.assign(this, fields); }, output() {} };
    const run = command => requestEnvironment(path, id, "exec", t.signal, [command], undefined, undefined, errors, job);
    assert.equal(await run("missing"), 1);
    assert.equal(job.state, "refused");
    assert.equal(job.receipt.code, null);
    assert.equal(job.receipt.neverStarted, true);
    await assert.rejects(run("lost"), error =>
      error instanceof EnvironmentOutcomeUnknown && /provider disappeared.*side effects/.test(error.message));
    assert.equal(job.receipt.code, null);
    assert.equal(job.receipt.neverStarted, undefined);
  } finally {
    stop.abort();
    await serving;
  }
});

test("a command losing its provider reports an unknown outcome and stop joins the outstanding cleanup", {
  skip: unixSocketUnavailable,
}, async t => {
  const root = await mkdtemp("/tmp/fabric-env-command-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalog = join(root, "long-directory-".repeat(6));
  await mkdir(catalog);
  const path = entryPath(catalog, "build");
  const record = await createEntry(path, "environment", {}, t.signal);
  const ready = Promise.withResolvers(), started = Promise.withResolvers(), ended = Promise.withResolvers();
  const closing = Promise.withResolvers(), release = Promise.withResolvers();
  let calls = 0;
  const serving = serveEnvironment(path, record.id, t.signal, async () => ({
    ended: ended.promise,
    async run(_command, _args, io) {
      calls++;
      started.resolve();
      await once(io.signal, "abort");
      throw io.signal.reason;
    },
    async close() {
      closing.resolve();
      await release.promise;
    },
  }), ready.resolve);
  try {
    await Promise.race([ready.promise, serving]);
    const command = assert.rejects(requestEnvironment(path, record.id, "exec", t.signal, ["build"]), error =>
      error instanceof EnvironmentOutcomeUnknown && /side effects/.test(error.message));
    await started.promise;
    ended.resolve();
    await closing.promise;
    await command;
    assert.equal(active(path), true);
    for (const action of ["start", "stop"]) {
      await assert.rejects(recoverSession(root, path, record, action), /still active/);
    }
    await assert.rejects(requestEnvironment(path, record.id, "ready", t.signal), /stopping/);
    const stop = stopSession(root, path, record, t.signal);
    await assert.rejects(requestEnvironment(path, record.id, "exec", t.signal, ["late"]), /stopping/);
    release.resolve();
    await stop;
    assert.equal(active(path), false);
    assert.equal(calls, 1);
  } finally {
    ended.resolve();
    release.resolve();
    await serving;
  }
});

test("a broken input stream cancels only its command and an early exit releases live input", {
  skip: unixSocketUnavailable,
}, async t => {
  const root = await mkdtemp("/tmp/fabric-env-input-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = entryPath(root, "work");
  const { id } = await createEntry(path, "environment", {}, t.signal);
  const ready = Promise.withResolvers(), reading = Promise.withResolvers(), consumed = Promise.withResolvers();
  const controller = new AbortController();
  const serving = serveEnvironment(path, id, controller.signal, async () => ({
    async run(command, _args, io) {
      if (command === "read") {
        reading.resolve();
        try {
          await buffer(io.stdin);
          consumed.resolve(io.signal.aborted);
        } catch (error) { consumed.reject(error); }
      }
      return { exitCode: 8, processes: [], signal: null };
    },
    async close() {},
  }), ready.resolve);
  try {
    await Promise.race([ready.promise, serving]);
    const input = new PassThrough();
    const command = assert.rejects(requestEnvironment(path, id, "exec", t.signal, ["read"], input), /input failed/);
    await reading.promise;
    input.destroy(new Error("input failed"));
    await command;
    assert.equal(await consumed.promise, true);
    const live = new PassThrough();
    assert.equal(await requestEnvironment(path, id, "exec", t.signal, ["finish"], live), 8);
    assert.ok(live.isPaused());
    assert.equal(live.listenerCount("error"), 0);
    live.destroy();
  } finally {
    controller.abort();
    await serving;
  }
});

test("recovery retains the owner until the provider confirms withdrawal and leaves unrelated files alone", {
  skip: unixSocketUnavailable,
}, async t => {
  const home = await mkdtemp("/tmp/fabric-env-recover-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = entryPath(home, "work");
  const record = await createEntry(path, "environment", {}, t.signal);
  const owner = join(path, "owner"), socket = join(path, "session.sock");
  const leftover = createServer();
  leftover.listen(join(home, "previous.sock"));
  await once(leftover, "listening");
  await rename(join(home, "previous.sock"), socket);
  await leftover[Symbol.asyncDispose]();
  const requests = [];
  let status = 503;
  await using provider = createServer((req, res) => {
    requests.push([req.method, req.url]);
    res.writeHead(status).end(JSON.stringify({ removed: status === 200 }));
  });
  provider.listen(join(home, "control.sock"));
  await once(provider, "listening");
  await writeFile(owner, "another-session", { mode: 0o600 });
  for (const action of ["start", "stop"]) {
    await assert.rejects(recoverSession(home, path, record, action), /Invalid environment session owner/);
  }
  assert.equal(requests.length, 0);
  await writeFile(owner, record.id);
  await assert.rejects(recoverSession(home, path, record, "stop"), /retry fabric env stop work/);
  assert.equal(await interruptedSession(path, record), true);
  status = 200;
  assert.equal(await recoverSession(home, path, record, "stop"), true);
  assert.equal(await interruptedSession(path, record), false);
  await assert.rejects(stat(socket), { code: "ENOENT" });
  assert.equal(await recoverSession(home, path, record, "start"), false);
  assert.deepEqual(requests, Array(2).fill(["DELETE", "/exports/env-" + record.id]));
  for (const action of ["start", "stop"]) {
    await writeFile(socket, "unrelated");
    await assert.rejects(recoverSession(home, path, record, action), /occupied/);
    assert.equal(await readFile(socket, "utf8"), "unrelated");
    await rm(socket);
  }
});

test("startup refuses an interrupted session without a publication ID while stop still releases it", {
  skip: unixSocketUnavailable,
}, async t => {
  const home = await mkdtemp("/tmp/fabric-env-publication-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = entryPath(home, "work");
  const record = await createEntry(path, "environment", {}, t.signal);
  const owner = join(path, "owner");
  const requests = [];
  await using provider = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers["fabric-publication-id"]]);
    res.writeHead(200).end(JSON.stringify({ removed: true }));
  });
  provider.listen(join(home, "control.sock"));
  await once(provider, "listening");

  await writeFile(owner, record.id, { mode: 0o600 });
  await assert.rejects(recoverSession(home, path, record, "start"), /without a publication ID.*fabric env stop work/);
  assert.equal(requests.length, 0);
  assert.equal(await interruptedSession(path, record), true);
  assert.equal(await readFile(owner, "utf8"), record.id);

  await stopSession(home, path, record, t.signal);
  assert.deepEqual(requests, [["DELETE", "/exports/env-" + record.id, undefined]]);
  assert.equal(await interruptedSession(path, record), false);

  const publicationId = randomUUID();
  await writeFile(owner, JSON.stringify({ id: record.id, publicationId }), { mode: 0o600 });
  assert.equal(await recoverSession(home, path, record, "start"), true);
  assert.deepEqual(requests.at(-1), ["DELETE", "/exports/env-" + record.id, publicationId]);
  assert.equal(requests.length, 2);
  assert.equal(await interruptedSession(path, record), false);

  for (const action of ["start", "stop"]) assert.equal(await recoverSession(home, path, record, action), false);
  assert.equal(requests.length, 2);
});

test("startup rejects a replaced workspace before contacting a provider", async t => {
  const home = await mkdtemp("/tmp/fabric-env-replaced-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = entryPath(home, "work");
  const record = await createEntry(path, "environment", {}, t.signal);
  await rm(join(path, "workspace"), { recursive: true });
  await symlink(home, join(path, "workspace"));
  await assert.rejects(guestSession(home, path, record, t.signal), /Workspace symlinks/);
  assert.equal(await interruptedSession(path, record), false);
});

test("reclaiming interrupted copies and removals only deletes owned staging directories", async t => {
  const root = await mkdtemp("/tmp/fabric-env-cleanup-");
  t.after(() => removeTree(root));
  const name = ".deleting-" + randomUUID();
  const foreign = join(root, name);
  await mkdir(foreign);
  await writeFile(join(foreign, "environment.json"), JSON.stringify({
    format: 1, id: randomUUID(), kind: "environment", name: "unrelated",
  }), { mode: 0o600 });
  const sentinel = join(foreign, "keep");
  await writeFile(sentinel, "keep");
  for (const phase of ["creating", "deleting"]) {
    const path = entryPath(root, "work");
    const { id } = await createEntry(path, "environment", {}, t.signal);
    const workspace = join(path, "workspace");
    await symlink(foreign, join(workspace, "outside"));
    await writeFile(join(workspace, "file"), "unfinished");
    await chmod(workspace, 0o555);
    await rename(path, join(root, "." + phase + "-" + id));
  }
  assert.deepEqual(await entries(root), []);
  await reclaimStaging(root);
  assert.deepEqual(await readdir(root), [name]);
  assert.equal(await readFile(sentinel, "utf8"), "keep");
});

test("cancelling a file write while input is open preserves the destination and removes the private staging file", async t => {
  const root = await mkdtemp("/tmp/fabric-env-write-");
  t.after(() => removeTree(root));
  const path = entryPath(root, "work");
  const { id } = await createEntry(path, "environment", {}, t.signal);
  const workspace = join(path, "workspace"), file = join(workspace, "file");
  await writeFile(file, "original");
  const reading = Promise.withResolvers();
  let sent = false;
  const input = new Readable({
    read() {
      if (sent) { reading.resolve(); return; }
      sent = true;
      this.push("partial");
    },
  });
  const controller = new AbortController();
  const writing = writeWorkspaceFile(workspace, id, "file", input, controller.signal);
  await Promise.race([reading.promise, writing]);
  assert.deepEqual(await readdir(workspace), ["file"]);
  assert.equal(await readFile(file, "utf8"), "original");
  controller.abort(new Error("stop writing"));
  await assert.rejects(writing, /stop writing/);
  assert.equal(await readFile(file, "utf8"), "original");
  assert.deepEqual((await readdir(path)).sort(), ["environment.json", "workspace"]);
});

test("an idle guest that loses its provider releases the control socket and runtime lease", { skip: unixSocketUnavailable }, async t => {
  const root = await mkdtemp("/tmp/fabric-env-lost-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = entryPath(root, "idle");
  const { id } = await createEntry(path, "environment", {}, t.signal);
  const ready = Promise.withResolvers(), ended = Promise.withResolvers();
  let closed = false;
  const serving = serveEnvironment(path, id, t.signal, async () => ({
    ended: ended.promise,
    async run() { assert.fail("no commands should run"); },
    async close() { closed = true; },
  }), ready.resolve);
  await Promise.race([ready.promise, serving]);
  assert.equal(active(path), true);
  ended.resolve();
  await serving;
  assert.equal(closed, true);
  assert.equal(active(path), false);
  await assert.rejects(stat(join(path, "session.sock")), { code: "ENOENT" });
});

test("an environment that switches protocols unasked ends the request, and a command's outcome is unknown", { skip: unixSocketUnavailable }, async t => {
  const root = await mkdtemp("/tmp/fabric-env-session-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = entryPath(root, "work"), { id } = await createEntry(path, "environment", {}, t.signal);
  const server = createSocketServer(socket => {
    socket.on("error", () => {}).once("data", () => { socket.write("HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: x\r\n\r\n"); });
  }).listen(join(path, "session.sock"));
  await once(server, "listening");
  t.after(() => server.close());
  await assert.rejects(requestEnvironment(path, id, "ready", t.signal), /switched protocols/);
  await assert.rejects(requestEnvironment(path, id, "exec", t.signal, ["true"]), EnvironmentOutcomeUnknown);
});
