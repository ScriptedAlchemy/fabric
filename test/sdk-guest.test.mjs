import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import test from "node:test";
import { ActorOutcomeUnknown, createFabric } from "@fabric/cli/sdk";
import { mainModule } from "../packages/cli/src/build-dir.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";

test("SDK returns live binary guest output, recorded logs and ordered task results", { skip: needsFederationBuild }, async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-sdk-guest-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await using fabric = createFabric({ home });
  const portable = { placement: "portable", project: false, cpus: 1, memoryMiB: 128 };
  const bytes = Buffer.from([65, 0, 66, 255]);
  const out = [], err = [];
  const job = fabric.submit("sh", ["-c", "cat; printf error >&2; exit 7"], {
    ...portable, stdin: bytes, onStdout: data => { out.push(Buffer.from(data)); }, onStderr: data => { err.push(Buffer.from(data)); },
  });
  const id = await job.id;
  const result = await job.result;
  assert.equal(result.exitCode, 7, result.diagnostics);
  assert.deepEqual(Buffer.concat(out), bytes);
  assert.deepEqual(result.stdout, bytes);
  assert.equal(Buffer.concat(err).toString(), "error");
  assert.equal((await fabric.inspect(id)).receipt.job, id);
  const logs = await fabric.logs(id);
  assert.ok(logs.includes(bytes));
  assert.ok(logs.includes(Buffer.from("error")));
  const config = { ...portable, stdin: Buffer.from("in"), env: { MARK: "!" } };
  const task = fabric.task("sh", config);
  config.stdin.fill(0);
  config.env.MARK = "?";
  const inputs = [["-c", 'cat; printf "one$MARK"'], ["-c", 'cat; printf "two$MARK"; exit 3']];
  const pending = task.map(inputs, { concurrency: 1 });
  inputs[1][1] = "changed";
  const results = await pending;
  assert.deepEqual(results.map(r => [r.exitCode, r.stdout.toString()]), [[0, "inone!"], [3, "intwo!"]]);
  assert.equal((await fabric.inspect(results[1].id)).state, "failed");
  const stop = new AbortController();
  const interrupted = fabric.task("sh", { ...portable, onStdout() { stop.abort(new Error("stop map")); } });
  const outcomes = await interrupted.mapSettled([["-c", "printf ready; exec sleep 120"], ["-c", "exit 1"]],
    { concurrency: 1, signal: stop.signal });
  assert.deepEqual(outcomes.map(o => [o.status, o.reason]), Array(2).fill(["rejected", stop.signal.reason]));
  assert.equal((await fabric.inspect(outcomes[0].id)).state, "cancelled");
  assert.equal(outcomes[1].id, undefined);
  assert.equal((await fabric.jobs()).length, 4);
});

function codingAgent(home, name) {
  const child = spawn(process.execPath, [mainModule, "agent", "--environment", name], { env: { ...process.env, FABRIC_HOME: home } });
  const closed = once(child, "close"), stderr = text(child.stderr);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function request(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const line = await lines.next();
    if (line.done) assert.fail(await stderr);
    const response = JSON.parse(line.value);
    assert.equal(response.id, id);
    assert.equal(response.error, undefined);
    return response.result;
  }
  return {
    async initialize() {
      await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
      child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    },
    async call(name, args = {}) {
      const result = await request("tools/call", { name, arguments: args });
      const message = result.content[0].text;
      if (result.isError) throw new Error(message);
      return message;
    },
    async [Symbol.asyncDispose]() {
      child.stdin.end();
      assert.equal((await closed)[0], 0, await stderr);
    },
  };
}

test("the MCP CLI and actors use one named guest, preserve stopped files and fork an independent snapshot", {
  skip: unixSocketUnavailable || needsFederationBuild,
}, async t => {
  await using fleet = await startLoopbackFleet(t.signal, ["--max-jobs", "2"]);
  await using fabric = createFabric({ home: fleet.home });
  const env = await fabric.environments.create("counts", { backend: "wasm", cpus: 1, memoryMiB: 256 });
  try {
    await using agent = codingAgent(fleet.home, env.name);
    await agent.initialize();
    await agent.call("fabric_write", { path: "note", text: "hello" });
    assert.equal(await agent.call("fabric_read", { path: "note" }), "hello");
    await assert.rejects(agent.call("fabric_read", { path: "../owner" }), /relative file path/);
    await env.files.write("count.sh", "read -r call\ncase \"$call\" in *'\"state\":0,\"message\":1}'*) ;; *) exit 9;; esac\nprintf 'once\\n' >> effects\nprintf '{\"state\":1,\"reply\":1}\\n'\n");
    const actor = await fabric.actor("counter", { environment: env.name, command: ["sh", "count.sh"], initialState: 0 });
    assert.equal(await actor.call(1, { id: "increment" }), 1);
    assert.equal(await actor.call(1, { id: "increment" }), 1);
    const [worker] = await fabric.jobs();
    await assert.rejects(agent.call("fabric_job", { id: worker.id }), /does not own/);
    const run = JSON.parse(await agent.call("fabric_run", { command: "cat", args: ["note", "-"], stdin: " world" }));
    assert.equal(run.stdout, "hello world");
    assert.deepEqual(JSON.parse(await agent.call("fabric_jobs")).map(row => row.id), [run.id]);
    assert.equal(JSON.parse(await agent.call("fabric_job", { id: run.id })).log, run.stdout);
    assert.equal((await fabric.environments.list())[0].state, "running");
    await assert.rejects(agent.call("fabric_write", { path: "note", text: "changed" }), /Stop counts first/);
    await assert.rejects(actor.call(2, { id: "uncertain" }), error =>
      error instanceof ActorOutcomeUnknown && error.id === "uncertain" && !!error.jobId);
    const uncertain = (await fabric.jobs())[0];
    assert.equal(uncertain.exitCode, 9);
    assert.equal((await actor.status()).pending.status, "unknown");
    await actor.recover("uncertain", 1, "verified");
    assert.equal(await actor.call(2, { id: "uncertain" }), "verified");
    assert.equal((await fabric.jobs()).length, 3);
    await actor.remove();
    await env.stop();
    assert.equal((await env.files.read("effects")).toString(), "once\n");
    await assert.rejects(env.files.read("../owner"), /relative file path/);
    await env.snapshot("original");
    try {
      const fork = await fabric.environments.fork("original", "branch");
      try {
        await fork.files.write("effects", "branch");
        assert.equal((await fork.files.read("effects")).toString(), "branch");
        assert.equal((await env.files.read("effects")).toString(), "once\n");
      } finally { await fork.remove(); }
    } finally { await fabric.environments.removeSnapshot("original"); }
  } finally { await env.stop(); await env.remove(); }
});
