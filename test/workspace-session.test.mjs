import assert from "node:assert/strict";
import test from "node:test";
import { openWorkspace } from "../federation/fabric/workspace-session.mjs";

function member(host, workspaces, run) {
  return {
    url: `https://${host}.example`,
    async capabilities() {
      return {
        backend: "workspace",
        host,
        workspaces,
        limits: { concurrency: 1, oneHostCpus: 20, maxMemoryMiB: 2048 },
        active: 0,
        freeCores: 20,
      };
    },
    run,
  };
}

test("logical paths route commands and their options to the workspace owner", async () => {
  const calls = [];
  const output = [];
  const front = member("a", ["frontend"], async (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd, env: options.env, input: options.input, hosts: options.hosts });
    options.onEvent({ type: "output", stream: "stdout", data: "done\n" });
    return { exitCode: 7 };
  });
  const api = member("b", ["api"], () => assert.fail("frontend command reached the API provider"));
  const session = await openWorkspace([front, api]);
  assert.deepEqual(session.workspaces, ["api", "frontend"]);
  const result = await session.run("node", ["build.mjs"], {
    cwd: "/workspace/frontend/src",
    env: { NODE_ENV: "test" },
    input: "fixture",
    onEvent: event => output.push(event),
  });
  assert.equal(result.exitCode, 7);
  assert.deepEqual(calls, [{
    command: "node",
    args: ["build.mjs"],
    cwd: "/workspace/frontend/src",
    env: { NODE_ENV: "test" },
    input: "fixture",
    hosts: 1,
  }]);
  assert.deepEqual(output.filter(event => event.type === "output"), [{ type: "output", stream: "stdout", data: "done\n" }]);
  await assert.rejects(async () => session.run("node", [], { cwd: "/workspace/missing" }));
  assert.equal(calls.length, 1);
});

test("session discovery rejects duplicate writable workspace ownership", async () => {
  const unexpectedRun = () => assert.fail("discovery submitted a command");
  await assert.rejects(openWorkspace([
    member("a", ["frontend"], unexpectedRun),
    member("b", ["frontend"], unexpectedRun),
  ]), /frontend/i);
});

test("commands on different members run concurrently and one member's queue is serialized", { timeout: 5000 }, async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const front = member("a", ["frontend", "docs"], async command => {
    calls.push(command);
    if (command === "first") {
      started.resolve();
      await release.promise;
    }
    return { exitCode: 0 };
  });
  const api = member("b", ["api"], async command => {
    calls.push(command);
    return { exitCode: 0 };
  });
  const session = await openWorkspace([front, api]);
  const first = session.run("first", [], { cwd: "/workspace/frontend" });
  const second = session.run("second", [], { cwd: "/workspace/docs" });
  try {
    await started.promise;
    await session.run("parallel", [], { cwd: "/workspace/api" });
    assert.deepEqual(calls, ["first", "parallel"]);
  } finally {
    release.resolve();
  }
  await Promise.all([first, second]);
  assert.deepEqual(calls, ["first", "parallel", "second"]);
});

test("already canceled and queued canceled jobs never reach their provider", { timeout: 5000 }, async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const session = await openWorkspace([member("a", ["frontend"], async command => {
    calls.push(command);
    if (command === "active") {
      started.resolve();
      await release.promise;
    }
    return { exitCode: 0 };
  })]);
  const cwd = "/workspace/frontend";
  await assert.rejects(async () => session.run("pre-canceled", [], { cwd, signal: AbortSignal.abort() }), { name: "AbortError" });
  const active = session.run("active", [], { cwd });
  const controller = new AbortController();
  const queued = assert.rejects(async () => session.run("queued", [], { cwd, signal: controller.signal }), { name: "AbortError" });
  try {
    await started.promise;
    controller.abort();
  } finally {
    release.resolve();
  }
  await Promise.all([active, queued]);
  await session.run("after", [], { cwd });
  assert.deepEqual(calls, ["active", "after"]);
});

test("a lost completion is returned to the caller without replaying the command", async () => {
  const calls = [];
  const disconnected = Object.assign(new Error("connection closed after submission"), { name: "ProviderDisconnected" });
  const session = await openWorkspace([
    member("a", ["frontend"], async command => {
      calls.push(command);
      if (command === "edit") throw disconnected;
      return { exitCode: 0 };
    }),
    member("b", ["api"], () => assert.fail("command moved to the wrong provider")),
  ]);
  const cwd = "/workspace/frontend";
  await assert.rejects(async () => session.run("edit", [], { cwd }), { name: "ProviderDisconnected" });
  await session.run("inspect", [], { cwd });
  assert.deepEqual(calls, ["edit", "inspect"]);
});
