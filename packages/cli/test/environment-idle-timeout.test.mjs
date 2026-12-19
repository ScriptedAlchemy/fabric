import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { requestEnvironment, serveEnvironment } from "../src/environment-session.ts";
import { createEntry, entryPath, parseConfig, readRecord, registry } from "../src/environment-store.ts";
import { environmentCommand } from "../src/environments.ts";
import { createFabric } from "../src/sdk.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";

const yieldToServer = () => new Promise(resolve => setImmediate(resolve));

test("idle timeout configuration is optional and uses one strict positive millisecond bound", () => {
  assert.equal(parseConfig({}).idleTimeoutMs, undefined);
  assert.equal(parseConfig({ idleTimeoutMs: 1 }).idleTimeoutMs, 1);
  assert.equal(parseConfig({ idleTimeoutMs: 2_147_483_647 }).idleTimeoutMs, 2_147_483_647);
  for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, "10s", null]) {
    assert.throws(() => parseConfig({ idleTimeoutMs: value }), /--idle-timeout needs a positive duration/);
  }
});

test("env create persists the parsed duration as idleTimeoutMs", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-idle-config-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const previousHome = process.env.FABRIC_HOME;
  process.env.FABRIC_HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.FABRIC_HOME;
    else process.env.FABRIC_HOME = previousHome;
  });

  await environmentCommand(["create", "timed", "--idle-timeout", "1m"], t.signal);
  const directory = await registry(home);
  const record = await readRecord(entryPath(directory, "timed"));
  assert.equal(record.idleTimeoutMs, 60_000);

  await assert.rejects(environmentCommand(["create", "bad", "--idle-timeout", "0"], t.signal), /positive duration/);
  await assert.rejects(readRecord(entryPath(directory, "bad")), /No environment named bad/);
});

test("SDK creation, snapshots and forks retain the idle timeout and copied workspace bytes", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-idle-snapshot-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await using fabric = createFabric({ home });
  const lab = await fabric.environments.create("lab", { idleTimeout: "2m" });
  await lab.files.write("keep.txt", "saved workspace");
  await lab.snapshot("green");
  const fork = await fabric.environments.fork("green", "experiment");
  const entries = await fabric.environments.list();
  assert.equal(entries.length, 3);
  for (const entry of entries) assert.equal(entry.idleTimeoutMs, 120_000);
  assert.equal(await fork.files.readText("keep.txt"), "saved workspace");
});

test("idle timeout waits for active work, survives status checks, and releases once after the final command", {
  skip: unixSocketUnavailable,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-idle-active-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = entryPath(root, "work");
  const { id } = await createEntry(path, "environment", { idleTimeoutMs: 1_000 }, t.signal);
  const ready = Promise.withResolvers();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const controller = new AbortController();
  let closes = 0;

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const serving = serveEnvironment(path, id, controller.signal, async () => ({
    async run(command) {
      if (command === "wait") {
        started.resolve();
        await release.promise;
      }
      return { exitCode: 0, processes: [], signal: null };
    },
    async close() { closes += 1; },
  }), ready.resolve);

  try {
    await Promise.race([ready.promise, serving]);
    const activeCommand = requestEnvironment(path, id, "exec", t.signal, ["wait"]);
    await started.promise;

    t.mock.timers.tick(5_000);
    await yieldToServer();
    assert.equal(closes, 0, "active work disarms the idle timer");

    release.resolve();
    assert.equal(await activeCommand, 0);
    await yieldToServer();

    t.mock.timers.tick(500);
    assert.equal(await requestEnvironment(path, id, "ready", t.signal), 0);
    t.mock.timers.tick(499);
    await yieldToServer();
    assert.equal(closes, 0, "a status check does not reset or extend the idle deadline");

    t.mock.timers.tick(1);
    await serving;
    assert.equal(closes, 1);
    await assert.rejects(stat(join(path, "session.sock")), { code: "ENOENT" });
  } finally {
    t.mock.timers.reset();
    controller.abort();
    release.resolve();
    await serving.catch(() => {});
  }
});

test("a queued command behind an open terminal keeps the idle timer disarmed until both settle", {
  skip: unixSocketUnavailable,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-idle-queue-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = entryPath(root, "work");
  const { id } = await createEntry(path, "environment", { idleTimeoutMs: 1_000 }, t.signal);
  const ready = Promise.withResolvers();
  const terminalStarted = Promise.withResolvers();
  const queuedStarted = Promise.withResolvers();
  const releaseTerminal = Promise.withResolvers();
  const releaseQueued = Promise.withResolvers();
  const controller = new AbortController();
  let closes = 0;

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const serving = serveEnvironment(path, id, controller.signal, async () => ({
    async run(command) {
      if (command === "terminal") {
        terminalStarted.resolve();
        await releaseTerminal.promise;
      } else {
        queuedStarted.resolve();
        await releaseQueued.promise;
      }
      return { exitCode: 0, processes: [], signal: null };
    },
    async close() { closes += 1; },
  }), ready.resolve);

  try {
    await Promise.race([ready.promise, serving]);
    const terminal = requestEnvironment(path, id, "exec", t.signal, ["terminal"]);
    await terminalStarted.promise;
    const queued = requestEnvironment(path, id, "exec", t.signal, ["queued"]);
    await queuedStarted.promise;

    t.mock.timers.tick(10_000);
    await yieldToServer();
    assert.equal(closes, 0, "the queued exec is still active");

    releaseTerminal.resolve();
    assert.equal(await terminal, 0);
    await yieldToServer();
    t.mock.timers.tick(10_000);
    await yieldToServer();
    assert.equal(closes, 0, "the queued exec still owns the idle gate");

    releaseQueued.resolve();
    assert.equal(await queued, 0);
    await yieldToServer();

    t.mock.timers.tick(999);
    assert.equal(closes, 0);
    t.mock.timers.tick(1);
    await serving;
    assert.equal(closes, 1);
  } finally {
    t.mock.timers.reset();
    controller.abort();
    releaseTerminal.resolve();
    releaseQueued.resolve();
    await serving.catch(() => {});
  }
});

test("an idle timeout closes a session whose response ended while streamed input is still open", {
  skip: unixSocketUnavailable,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-idle-stdin-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = entryPath(root, "work");
  const { id } = await createEntry(path, "environment", { idleTimeoutMs: 1_000 }, t.signal);
  const ready = Promise.withResolvers();
  const controller = new AbortController();
  let closes = 0, runs = 0;

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const serving = serveEnvironment(path, id, controller.signal, async () => ({
    async run(_command, _args, io) {
      runs += 1;
      // A pending stdin read keeps input.return() waiting after the response ends.
      void io.stdin[Symbol.asyncIterator]().next().catch(() => {});
      return { exitCode: 0, processes: [], signal: null };
    },
    async close() { closes += 1; },
  }), ready.resolve);

  let req;
  try {
    await Promise.race([ready.promise, serving]);
    req = request({ socketPath: join(path, "session.sock"), method: "POST", path: "/exec", agent: false,
      headers: { "x-fabric-environment": id, "x-fabric-stdin": "1" } });
    const response = new Promise((resolve, reject) => {
      req.once("response", resolve);
      req.on("error", reject);
    });
    req.write(JSON.stringify(["finish"]) + "\n");
    const res = await response;
    assert.equal(res.statusCode, 200);
    const chunks = [];
    for await (const bytes of res) chunks.push(bytes);
    const body = Buffer.concat(chunks);
    assert.equal(body[0], 3);
    assert.equal(JSON.parse(body.subarray(5, 5 + body.readUInt32BE(1))).code, 0);
    assert.equal(runs, 1);
    await yieldToServer();

    t.mock.timers.tick(1_000);
    await serving;
    assert.equal(closes, 1);
    await assert.rejects(stat(join(path, "session.sock")), { code: "ENOENT" });
  } finally {
    req?.destroy();
    t.mock.timers.reset();
    controller.abort();
    await serving.catch(() => {});
  }
});

test("omitted idle timeout does not stop, while explicit stop still releases once", {
  skip: unixSocketUnavailable,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-idle-off-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = entryPath(root, "work");
  const { id } = await createEntry(path, "environment", {}, t.signal);
  const ready = Promise.withResolvers();
  let closes = 0;

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const serving = serveEnvironment(path, id, t.signal, async () => ({
    async run() { assert.fail("no command should run"); },
    async close() { closes += 1; },
  }), ready.resolve);

  try {
    await Promise.race([ready.promise, serving]);
    t.mock.timers.tick(2_147_483_647);
    await yieldToServer();
    assert.equal(closes, 0);
    await requestEnvironment(path, id, "stop", t.signal);
    await serving;
    assert.equal(closes, 1);
  } finally {
    t.mock.timers.reset();
    await serving.catch(() => {});
  }
});

test("provider loss cancels idle timing and a late command settlement cannot rearm it", {
  skip: unixSocketUnavailable,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-idle-loss-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = entryPath(root, "work");
  const { id } = await createEntry(path, "environment", { idleTimeoutMs: 1_000 }, t.signal);
  const ready = Promise.withResolvers();
  const started = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const providerLost = Promise.withResolvers();
  const lateSettled = Promise.withResolvers();
  const controller = new AbortController();
  let closes = 0;

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const serving = serveEnvironment(path, id, controller.signal, async () => ({
    ended: providerLost.promise,
    async run(_command, _args, io) {
      started.resolve();
      io.signal.addEventListener("abort", () => { aborted.resolve(); }, { once: true });
      await once(io.signal, "abort");
      lateSettled.resolve();
      return { exitCode: 0, processes: [], signal: null };
    },
    async close() {
      await lateSettled.promise;
      closes += 1;
    },
  }), ready.resolve);

  try {
    await Promise.race([ready.promise, serving]);
    const command = requestEnvironment(path, id, "exec", t.signal, ["wait"]);
    command.catch(() => {});
    await started.promise;
    providerLost.resolve();
    await aborted.promise;
    await serving;
    assert.equal(closes, 1);
    await assert.rejects(stat(join(path, "session.sock")), { code: "ENOENT" });

    // Give the late request finally block a chance to run after close has observed its settlement. A second
    // timer at the configured delay would represent the forbidden rearm.
    t.mock.timers.tick(1_000);
    await yieldToServer();
    assert.equal(closes, 1);
  } finally {
    t.mock.timers.reset();
    controller.abort();
    await serving.catch(() => {});
  }
});
