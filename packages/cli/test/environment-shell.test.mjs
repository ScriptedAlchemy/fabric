import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { active, requestEnvironment, serveEnvironment } from "../src/environment-session.ts";
import { createEntry, entryPath } from "../src/environment-store.ts";
import { frames, shellDetached, terminalResize } from "../src/environment-terminal.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";

async function environment(t, options, run) {
  const home = await mkdtemp("/tmp/fabric-env-shell-");
  const path = entryPath(home, "work");
  const { id } = await createEntry(path, "environment", options, t.signal);
  const ready = Promise.withResolvers();
  const stop = new AbortController();
  let closes = 0;
  const serving = serveEnvironment(path, id, stop.signal, async () => ({
    run, async close() { closes++; },
  }), ready.resolve);
  t.after(async () => {
    stop.abort();
    try { await serving; } finally { await rm(home, { recursive: true, force: true }); }
  });
  await Promise.race([ready.promise, serving]);
  return {
    request: (action, signal = t.signal, ...args) => requestEnvironment(path, id, action, signal, ...args),
    released: () => !active(path), serving, closes: () => closes,
  };
}

const packet = bytes => [...frames(1, Buffer.from(bytes))][0];
const sink = chunks => new Writable({ write(bytes, _, callback) { chunks.push(Buffer.from(bytes)); callback(); } });

test("a terminal survives disconnect, rejects concurrent clients, and reattaches with new dimensions", {
  skip: unixSocketUnavailable,
}, async t => {
  const started = Promise.withResolvers(), received = Promise.withResolvers(), resized = Promise.withResolvers();
  const exit = Promise.withResolvers();
  let terminals = 0;
  const env = await environment(t, {}, async (command, args, io) => {
    if (command === "after-shell") return { exitCode: 6, processes: [], signal: null };
    terminals++;
    const input = io.stdin[Symbol.asyncIterator]();
    started.resolve(io);
    assert.equal(command, "/run/fabric-span/agent");
    assert.deepEqual(args, ["terminal", "24", "80", "xterm", "/bin/sh", "-i"]);
    received.resolve((await input.next()).value);
    resized.resolve((await input.next()).value);
    await exit.promise;
    return { exitCode: 17, processes: [], signal: null };
  });
  const first = new AbortController();
  const firstInput = new PassThrough();
  const secondInput = new PassThrough();
  try {
    const initial = env.request("shell", first.signal, ["24", "80", "xterm"], firstInput, sink([]));
    initial.catch(() => {});
    const io = await started.promise;
    await assert.rejects(env.request("shell", t.signal, ["30", "100", "xterm"]), /already attached/);
    await assert.rejects(env.request("exec", t.signal, ["after-shell"]), /shell.*active/);

    const complete = packet("start preview\n");
    firstInput.write(Buffer.concat([complete, packet("partial").subarray(0, 7)]));
    assert.deepEqual(await received.promise, complete);
    first.abort(new Error("connection lost"));
    await assert.rejects(initial, /connection lost/);
    await env.request("ready");
    assert.equal(io.signal.aborted, false);
    const refusedInput = new PassThrough();
    refusedInput.end("actor message");
    await assert.rejects(env.request("exec", t.signal, ["after-shell"], refusedInput), /shell.*active/);

    for (let index = 1; index <= 8; index++) await io.onStdout(Buffer.alloc(65536, index));
    await io.onStderr(Buffer.from([0xfe]));
    const output = [], errors = [];
    const reattached = env.request("shell", t.signal, ["50", "120", "xterm-256color"], secondInput, sink(output), sink(errors));
    reattached.catch(() => {});
    assert.deepEqual(await Promise.race([resized.promise, reattached]), terminalResize(50, 120));
    exit.resolve();
    assert.equal(await reattached, 17);
    assert.equal(refusedInput.read()?.toString(), "actor message");
    assert.equal(terminals, 1);
    assert.deepEqual(Buffer.concat(output), Buffer.concat([6, 7, 8].map(byte => Buffer.alloc(65536, byte))));
    assert.deepEqual(Buffer.concat(errors), Buffer.from([0xfe]));
    assert.equal(await env.request("exec", t.signal, ["after-shell"]), 6);
    await env.request("stop");
    assert.equal(env.released(), true);
  } finally {
    first.abort();
    firstInput.destroy();
    secondInput.destroy();
    exit.resolve();
  }
});

test("an attached terminal disarms idle expiry and Ctrl-] starts the detached idle period", {
  skip: unixSocketUnavailable,
}, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers(), cancelled = Promise.withResolvers();
  const env = await environment(t, { idleTimeoutMs: 1000 }, async (_command, _args, io) => {
    started.resolve();
    await once(io.signal, "abort");
    cancelled.resolve();
    throw io.signal.reason;
  });
  const client = new AbortController();
  const input = new PassThrough();
  const job = { update(fields) { Object.assign(this, fields); }, exited() { assert.fail("detach has no guest exit"); } };
  try {
    const attached = env.request("shell", client.signal, ["24", "80", "xterm"], input, undefined, undefined, job);
    attached.catch(() => {});
    await started.promise;
    t.mock.timers.tick(5000);
    assert.equal(await env.request("ready"), 0);
    client.abort(shellDetached);
    assert.equal(await attached, 0);
    assert.equal(job.state, "detached");
    await env.request("ready");
    t.mock.timers.tick(999);
    assert.equal(await env.request("ready"), 0);
    t.mock.timers.tick(1);
    await cancelled.promise;
    await env.serving;
    assert.equal(env.closes(), 1);
    assert.equal(env.released(), true);
  } finally {
    client.abort();
    input.destroy();
    t.mock.timers.reset();
  }
});
