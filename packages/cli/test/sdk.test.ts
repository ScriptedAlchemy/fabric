import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { TestContext } from "node:test";
import { serveAgent } from "../src/agent-tools.ts";
import { mainModule } from "../src/build-dir.ts";
import { requestEnvironment, serveEnvironment } from "../src/environment-session.ts";
import { requireLock } from "../src/environment-store.ts";
import { ActorOutcomeUnknown, createFabric } from "../src/sdk.ts";
import { claimActorDispatch, openActor } from "../src/sdk-actor.ts";
import type { ActorDefinition } from "../src/sdk-actor.ts";
import { parseRunPlan } from "../src/sdk-task-plan.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";

async function scratch(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "fabric-sdk-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("an explicitly empty provider list cannot broaden a Span to the fleet", async t => {
  await using fabric = createFabric({ home: await scratch(t) });
  await assert.rejects(fabric.environments.create("pair", { placement: "span", providers: [] }), /at least one provider/);
  assert.deepEqual(await fabric.environments.list(), []);
});

test("SDK plans, copies and live environments opt into the same project placement", async t => {
  const project = await scratch(t);
  await using fabric = createFabric({ home: await scratch(t), project });
  await writeFile(join(project, "fabric.ts"), `
    throw new Error("evaluated");
    export const project = { placement: { span: ["alpha", "beta"] }, cpus: 3 };
  `);
  const plan = await fabric.plan("echo", [], { placement: "project" });
  assert.deepEqual(plan.members, ["alpha", "beta"]);
  await assert.rejects(fabric.environments.create("conflict", { live: ".", placement: "project", on: "alpha" }),
    /Use --placement project alone/);
  await fabric.environments.create("pair", { live: ".", placement: "project", cpus: 2 });
  const [pair] = await fabric.environments.list();
  assert.equal(pair?.placement, "span");
  assert.deepEqual(pair.members, plan.members);
  assert.equal(pair.cpus, 2);
  assert.equal(plan.requested.cpus, 3);
  await fabric.environments.create("copy", { from: ".", placement: "project" });
  const copy = (await fabric.environments.list()).find(env => env.name === "copy");
  assert.equal(copy?.placement, "span");
  assert.deepEqual(copy.members, plan.members);
  assert.equal(copy.cpus, 3);
});

test("SDK environment creation snapshots forward and CUDA options and requires a dispatch opt-in", async t => {
  await using fabric = createFabric({ home: await scratch(t) });
  const forward = ["3010:4010", "3011"];
  const image = "sha256:" + "a".repeat(64);
  const allowCuda = { workspace: "gpu-tools", image };
  await assert.rejects(fabric.environments.create("denied", { allowCuda }), /allowCuda requires allowDispatch/);
  const created = fabric.environments.create("dev", { backend: "native-vm", forward, allowDispatch: true, allowCuda });
  forward.splice(0, 2, "9");
  allowCuda.workspace = "changed";
  allowCuda.image = "changed";
  assert.equal((await created).name, "dev");
  const rows = await fabric.environments.list();
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row?.dispatch, true);
  assert.deepEqual(row.forwards, [{ local: 3010, guest: 4010 }, { local: 3011, guest: 3011 }]);
  assert.deepEqual(row.cuda, { workspace: "gpu-tools", image });
});

test("SDK task environment creation sends the explicit pin and keeps dash-prefixed values literal", async t => {
  await using fabric = createFabric({ home: await scratch(t) });
  const pin = "SHA256:" + "a".repeat(64) + "@" + "b".repeat(64);
  const fromTask = { name: "repo.test", pin };
  const creating = fabric.environments.create("task", { fromTask });
  fromTask.pin = "invalid";
  await assert.rejects(creating, /No running Fabric provider/);
  await assert.rejects(fabric.environments.create("unsealed", { fromTask: { name: "repo.test", pin: "--allow-dispatch" } }),
    /one explicit --pin/);
  await assert.rejects(fabric.environments.create("override", { fromTask: { name: "repo.test", pin }, cpus: 2 }),
    /--from-task/);
  assert.deepEqual(await fabric.environments.list(), []);
});

test("SDK frozen checks preserve submitted output paths, history and cancellation", async t => {
  await using fabric = createFabric({ home: await scratch(t) });
  const env = await fabric.environments.create("work", { on: "missing" });
  await env.files.write("--", "old output one");
  await env.files.write("out.bin", "old output two");
  await env.files.write("marker", "unchanged input");
  const output = ["--", "out.bin"];
  const expect = ["marker=" + "0".repeat(64)];
  const job = env.submitCheck("true", ["--literal"], { frozen: true, output, expect });
  output.splice(0, 2, "marker");
  expect.length = 0;
  const id = await job.id;
  const result = await job.result;
  assert.equal(result.id, id);
  assert.match(result.diagnostics, /checking work · frozen copy/);
  const recorded = await fabric.inspect(id);
  assert.equal(recorded.state, "refused");
  assert.equal(recorded.exitCode, undefined);
  assert.equal(recorded.verification?.status, "stale");
  assert.match(recorded.verification.problems.join("\n"), /marker is stale/);
  assert.equal(recorded.verification.frozen?.files, 1);
  assert.equal(recorded.verification.frozen.bytes, Buffer.byteLength("unchanged input"));
  assert.equal(await env.files.readText("--"), "old output one");
  assert.equal(await env.files.readText("out.bin"), "old output two");

  const invalid = await env.check("true", [], { output: ["--frozen"] });
  assert.equal(invalid.id, undefined);
  assert.match(invalid.stderr.toString(), /--output needs --frozen/);
  const cancelled = env.submitCheck("true", [], { frozen: true, onReport: () => cancelled.cancel() });
  const resultCancelled = assert.rejects(cancelled.result, /Fabric submission cancelled/);
  const cancelledId = await cancelled.id;
  await resultCancelled;
  assert.equal((await fabric.inspect(cancelledId)).id, cancelledId);
});

test("an actor serializes calls, recognizes finished requests and blocks ambiguous side effects across clients", async t => {
  const home = await scratch(t);
  const definition: ActorDefinition = { environment: "counter", command: ["count"], initialState: 0 };
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let attempts = 0;
  const execute = async (environment: string, command: readonly string[], input: string) => {
    assert.equal(environment, "counter");
    assert.deepEqual(command, ["count"]);
    const { id, state, message } = JSON.parse(input) as { id: string; state: number; message: number };
    attempts++;
    if (id === "first") { entered.resolve(); await release.promise; }
    if (id === "lost") throw new Error("Lost reply after effect");
    return { exitCode: 0, signal: null, stdout: Buffer.from(JSON.stringify({ state: state + message, reply: state })),
      stderr: Buffer.alloc(0), diagnostics: "", clipped: { stdout: false, stderr: false, diagnostics: false } };
  };
  const actor = await openActor(home, "counter", definition, execute);
  const other = await openActor(home, "counter", undefined, execute);
  const first = actor.call(1, { id: "first" });
  const stop = new AbortController();
  const cancelled = actor.call(100, { id: "skipped", signal: stop.signal });
  const second = actor.call(2, { id: "second" });
  await entered.promise;
  stop.abort(new Error("Skipped in the queue"));
  await assert.rejects(cancelled, error => error === stop.signal.reason);
  assert.equal((await other.status()).pending?.status, "running");
  await assert.rejects(other.recover("first", 1, 0), /still running/);
  await assert.rejects(other.call(10), /unresolved call first/);
  release.resolve();
  assert.deepEqual(await Promise.all([first, second]), [0, 1]);
  assert.equal(await other.call(1, { id: "first" }), 0);
  await assert.rejects(other.call(2, { id: "first" }), /another message/);
  await assert.rejects(actor.call(3, { id: "lost" }), error =>
    error instanceof ActorOutcomeUnknown && error.id === "lost" && error.cause instanceof Error && error.cause.message === "Lost reply after effect");
  assert.deepEqual(await other.status(), { state: 3, pending: { id: "lost", status: "unknown" } });
  await assert.rejects(other.remove(), /Reconcile/);
  await assert.rejects(other.call(3, { id: "lost" }), /unresolved/);
  await other.recover("lost", 6, 3);
  assert.equal(await actor.call(3, { id: "lost" }), 3);
  assert.equal(attempts, 3);
  assert.deepEqual(await actor.status(), { state: 6, pending: null });
  await other.remove();
  await openActor(home, "counter", definition, execute);
  await assert.rejects(actor.remove(), /removed or replaced/);
});

test("actors reject invalid definitions and IDs before reserving a call, and keep dispatched cancellations unresolved", async t => {
  const home = await scratch(t);
  const entered = Promise.withResolvers<void>();
  let attempts = 0;
  const execute = async (_env: string, _command: readonly string[], _input: string, signal?: AbortSignal): Promise<never> => {
    attempts++;
    entered.resolve();
    return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
  };
  const definition: ActorDefinition = { environment: "counts", command: ["count"], initialState: 0 };
  await assert.rejects(openActor(home, "count", { ...definition, environment: "../counts" }, execute), /environment/);
  await assert.rejects(openActor(home, "count", { ...definition, command: ["count", "\0"] }, execute), /NUL/);
  assert.deepEqual(await readdir(home), []);
  const actor = await openActor(home, "count", definition, execute);
  await assert.rejects(actor.call(1, { id: "a\0b" }), /call ID/);
  await assert.rejects(actor.call(1, { id: "a", signal: AbortSignal.abort(new Error("before")) }), /before/);
  assert.deepEqual(await actor.status(), { state: 0, pending: null });
  const stop = new AbortController();
  const pending = actor.call(1, { id: "a", signal: stop.signal });
  await entered.promise;
  stop.abort(new Error("after"));
  await assert.rejects(pending, e => e instanceof ActorOutcomeUnknown && e.cause === stop.signal.reason);
  await using fabric = createFabric({ home });
  const reopened = await fabric.actor("count");
  assert.deepEqual(await reopened.status(), { state: 0, pending: { id: "a", status: "unknown" } });
  await assert.rejects(reopened.call(1, { id: "a" }), /unresolved/);
  await fabric.close();
  await assert.rejects(reopened.recover("a", 1, "done"), /client closed/);
  await assert.rejects(reopened.remove(), /client closed/);
  await assert.rejects(reopened.call(1), /client closed/);
  await actor.recover("a", 1, "done");
  assert.equal(await actor.call(1, { id: "a" }), "done");
  assert.equal(attempts, 1);
});

test("actor recovery waits for workspace effects and reconciled session cleanup", async t => {
  const home = await scratch(t);
  await using fabric = createFabric({ home });
  await fabric.environments.create("worker");
  const [record] = await fabric.environments.list();
  assert.ok(record);
  const path = join(home, "environments", "environment-worker");
  const owner = join(path, "owner");
  await writeFile(owner, record.id, { mode: 0o600 });
  using runtime = requireLock(join(path, "runtime.sqlite"), "test session runtime lock");
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const effect = finish.promise.then(() => writeFile(join(path, "workspace", "effect"), "written after cancellation"));
  t.after(async () => { finish.resolve(); await effect; });
  const actor = await openActor(home, "worker", { environment: "worker", command: ["worker"], initialState: 0 },
    (_env, _argv, _input, signal) => {
      started.resolve();
      return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
    });
  const other = await fabric.actor("worker");
  const stop = new AbortController();
  const call = actor.call(1, { id: "pending", signal: stop.signal });
  await started.promise;
  stop.abort();
  await assert.rejects(call, ActorOutcomeUnknown);
  assert.deepEqual(await other.status(), { state: 0, pending: { id: "pending", status: "unknown" } });
  await assert.rejects(other.recover("pending", 1, "done"), /Stop the environment/);
  assert.deepEqual(await readdir(join(path, "workspace")), []);
  finish.resolve();
  await effect;
  runtime[Symbol.dispose]();
  await assert.rejects(other.recover("pending", 1, "done"), /Stop the environment/);
  await unlink(owner);
  {
    using operation = requireLock(join(path, "operation.sqlite"), "test environment startup lock");
    await assert.rejects(other.recover("pending", 1, "done"), /operation is in progress/);
  }
  await other.recover("pending", 1, "done");
  assert.equal(await actor.call(1, { id: "pending" }), "done");
});

test("a surviving CLI blocks actor recovery and late dispatch tickets expire on recovery", async t => {
  const home = await scratch(t);
  const tickets: string[] = [];
  const actor = await openActor(home, "worker", { environment: "worker", command: ["worker"], initialState: 0 },
    async (_env, _argv, _input, _signal, _onJob, ticket) => {
      tickets.push(ticket);
      if (tickets.length === 2) await claimActorDispatch(home, ticket);
      throw new Error("Submission response lost");
    });
  await assert.rejects(actor.call(1, { id: "late" }), ActorOutcomeUnknown);
  await actor.recover("late", 1, "reconciled");
  await assert.rejects(claimActorDispatch(home, tickets[0]!), /no longer owns/);
  await assert.rejects(actor.call(2, { id: "survivor" }), ActorOutcomeUnknown);
  await assert.rejects(actor.recover("survivor", 2, "reconciled"), /still running/);
});

test("SDK actor recovery cannot race a disconnected guest command's last effect", { skip: unixSocketUnavailable }, async t => {
  const home = await scratch(t);
  await using submitter = createFabric({ home });
  await using reconciler = createFabric({ home });
  const env = await submitter.environments.create("worker");
  const [record] = await submitter.environments.list();
  assert.ok(record);
  const path = join(home, "environments", "environment-worker");
  const ready = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const session = new AbortController();
  const stop = new AbortController();
  let running = false;
  const serving = serveEnvironment(path, record.id, session.signal, async () => ({
    async run(_file, _argv, io) {
      assert.ok(io?.signal);
      const cancelled = once(io.signal, "abort");
      running = true;
      started.resolve();
      try {
        await cancelled;
        disconnected.resolve();
        await finish.promise;
        await writeFile(join(path, "workspace", "effect"), "complete");
        throw io.signal.reason;
      } finally { finished.resolve(); }
    },
    async close() { if (running) await finished.promise; },
  }), ready.resolve);
  try {
    await Promise.race([ready.promise, serving]);
    const actor = await submitter.actor("worker", { environment: "worker", command: ["worker"], initialState: 0 });
    const other = await reconciler.actor("worker");
    const call = actor.call(1, { id: "pending", signal: stop.signal });
    const entered = await Promise.race([started.promise, call]);
    assert.equal(entered, undefined);
    stop.abort();
    await assert.rejects(call, ActorOutcomeUnknown);
    await disconnected.promise;
    await assert.rejects(other.recover("pending", 1, "done"), /Stop the environment/);
    assert.deepEqual(await readdir(join(path, "workspace")), []);
    finish.resolve();
    await env.stop();
    assert.equal(await env.files.readText("effect"), "complete");
    await other.recover("pending", 1, "done");
    assert.equal(await actor.call(1, { id: "pending" }), "done");
  } finally {
    stop.abort();
    finish.resolve();
    session.abort();
    await serving;
  }
});

test("diagnostic text alone cannot release or complete an actor dispatch", async t => {
  const home = await scratch(t);
  const actor = await openActor(home, "worker", { environment: "worker", command: ["worker"], initialState: 0 },
    async () => ({ exitCode: 1, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0),
      diagnostics: "fabric: environment command not dispatched\n", clipped: { stdout: false, stderr: false, diagnostics: false } }));
  await assert.rejects(actor.call(1, { id: "pending" }), ActorOutcomeUnknown);
  assert.deepEqual(await actor.status(), { state: 0, pending: { id: "pending", status: "unknown" } });
  await assert.rejects(actor.call(1, { id: "pending" }), /unresolved call/);
});

test("an active shell refuses an actor before dispatch and releases its reservation", { skip: unixSocketUnavailable }, async t => {
  const home = await scratch(t);
  await using fabric = createFabric({ home });
  await fabric.environments.create("worker");
  const [record] = await fabric.environments.list();
  assert.ok(record);
  const path = join(home, "environments", "environment-worker");
  const ready = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const session = new AbortController();
  const serving = serveEnvironment(path, record.id, session.signal, async () => ({
    async run(_file, _argv, io) {
      assert.ok(io?.signal);
      started.resolve();
      await once(io.signal, "abort");
      throw io.signal.reason;
    },
    async close() {},
  }), ready.resolve);
  try {
    await Promise.race([ready.promise, serving]);
    const shell = requestEnvironment(path, record.id, "shell", session.signal, ["24", "80", "xterm"], new PassThrough());
    await Promise.race([started.promise, shell]);
    const actor = await fabric.actor("worker", { environment: "worker", command: ["worker"], initialState: 0 });
    try {
      await assert.rejects(actor.call(1, { id: "busy" }), error =>
        error instanceof Error && !(error instanceof ActorOutcomeUnknown) && /shell.*active/.test(error.message));
      assert.deepEqual(await actor.status(), { state: 0, pending: null });
    } finally {
      session.abort();
      await shell.catch(() => {});
    }
  } finally {
    session.abort();
    await serving;
  }
});

test("a confirmed missing environment releases an actor call and its digest", async t => {
  const home = await scratch(t);
  await using fabric = createFabric({ home });
  const actor = await fabric.actor("worker", { environment: "worker", command: ["worker"], initialState: 0 });
  for (const message of [1, 2]) {
    await assert.rejects(actor.call(message, { id: "same" }), error =>
      error instanceof Error && !(error instanceof ActorOutcomeUnknown) && /No environment named worker/.test(error.message));
    assert.deepEqual(await actor.status(), { state: 0, pending: null });
  }
  assert.deepEqual(await fabric.jobs(), []);
  await fabric.environments.create("worker");
  const [record] = await fabric.environments.list();
  assert.ok(record);
  await writeFile(join(home, "environments", "environment-worker", "owner"), record.id, { mode: 0o600 });
  await assert.rejects(actor.call(3, { id: "same" }), error =>
    error instanceof Error && !(error instanceof ActorOutcomeUnknown) && /previous session was interrupted/.test(error.message));
  assert.deepEqual(await actor.status(), { state: 0, pending: null });
  assert.equal((await fabric.jobs()).length, 1);
});

test("reading SDK history leaves an absent home untouched and invalid or cancelled maps dispatch nothing", async t => {
  const folder = await scratch(t);
  await using fabric = createFabric({ home: join(folder, "absent") });
  assert.deepEqual(await fabric.jobs(), []);
  await assert.rejects(fabric.inspect("missing"), /No matching job/);
  await assert.rejects(fabric.logs("missing"), /No matching job/);
  const task = fabric.task("echo", { project: false });
  await assert.rejects(task.map([["one"], ["two\0"]]), /NUL/);
  await assert.rejects(task.map([[]], { concurrency: 0 }), /concurrency/);
  const reason = new Error("No dispatch");
  const signal = AbortSignal.abort(reason);
  await assert.rejects(task.map([["one"]], { signal }), error => error === reason);
  assert.deepEqual(await task.mapSettled([["one"], ["two"]], { signal }), Array(2).fill({ status: "rejected", reason }));
  await assert.rejects(task.run([], { signal }), error => error === reason);
  await assert.rejects(fabric.environments.create("one", { signal }), error => error === reason);
  await assert.rejects(fabric.environments.list({ signal }), error => error === reason);
  assert.deepEqual(await readdir(folder), []);
});

test("submitted job exposes its ID, placement failure and diagnostics independently of command output", async t => {
  const home = await scratch(t);
  await using fabric = createFabric({ home });
  const job = fabric.submit("uname", ["--"], { project: false, placement: { on: "missing" } });
  const id = await job.id;
  const result = await job.result;
  assert.equal(result.id, id);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.stdout, Buffer.alloc(0));
  assert.match(result.diagnostics, /No running Fabric provider/);
  const refused = await fabric.inspect(id);
  assert.equal(refused.state, "refused");
  assert.equal(refused.exitCode, undefined);
  assert.equal((await fabric.jobs())[0]!.id, id);
  assert.deepEqual(await fabric.logs(id), Buffer.alloc(0));
});

test("a task snapshots its argument prefix and prepends it to every run, submit, map and mapSettled command", async t => {
  const home = await scratch(t);
  await using fabric = createFabric({ home });
  // A missing provider refuses each job after the CLI records its workload, which hashes the full command.
  const options = { project: false, placement: { on: "missing" } } as const;
  const workload = async (id: string | Promise<string> | undefined) => {
    assert.ok(id !== undefined);
    return (await fabric.inspect(await id)).workload;
  };
  const direct = (args: string[]) => workload(fabric.submit("npm", args, options).id);
  const prefix = ["run", "test"];
  const task = fabric.task("npm", prefix, options);
  prefix[0] = "changed";
  prefix.push("--extra");
  const [run, bare, submitted, mapped, settled] = await Promise.all([
    task.run(["--", "one"]).then(result => workload(result.id)),
    task.run().then(result => workload(result.id)),
    workload(task.submit(["two"]).id),
    task.map([["three"], ["four"]]).then(results => Promise.all(results.map(result => workload(result.id)))),
    task.mapSettled([["five"]]).then(([outcome]) => {
      assert.ok(outcome?.status === "fulfilled");
      return workload(outcome.value.id);
    }),
  ]);
  assert.equal(run, await direct(["run", "test", "--", "one"]));
  assert.equal(bare, await direct(["run", "test"]));
  assert.equal(submitted, await direct(["run", "test", "two"]));
  assert.deepEqual(mapped, [await direct(["run", "test", "three"]), await direct(["run", "test", "four"])]);
  assert.equal(settled, await direct(["run", "test", "five"]));
  assert.notEqual(run, await direct(["changed", "test", "--extra", "--", "one"]));
  const withoutPrefix = fabric.task("npm", options);
  assert.equal(await workload((await withoutPrefix.run(["test"])).id), await direct(["test"]));
  assert.throws(() => fabric.task("npm", ["run\0"], options), TypeError);
  // @ts-expect-error A prefix must be an array of strings.
  assert.throws(() => fabric.task("npm", "test"), TypeError);
  // @ts-expect-error A prefix must be an array of strings.
  assert.throws(() => fabric.task("npm", [1]), TypeError);
  // @ts-expect-error Two option objects would silently discard the second.
  assert.throws(() => fabric.task("npm", options, options), TypeError);
  assert.equal((await fabric.jobs()).length, 15);
});

test("plan returns the CLI's dry-run plan for the same run flags, without arguments or secrets, and records nothing", async t => {
  const folder = await scratch(t);
  const home = join(folder, "home"), project = join(folder, "project");
  await mkdir(project);
  await using fabric = createFabric({ home, project });
  const options = { placement: "fleet", cpus: 2, memoryMiB: 256, network: "direct", env: { TOKEN: "hunter2" } } as const;
  const planned = await fabric.plan("echo", ["secret-argument"], options);
  const cli = spawnSync(process.execPath, [mainModule, "run", "--dry-run", "--json", "--preset", "fleet", "--project", project,
    "--network", "direct", "--cpus", "2", "--memory-mib", "256", "--env", "TOKEN=hunter2", "--", "echo", "secret-argument"],
  { encoding: "utf8", env: { ...process.env, FABRIC_HOME: home } });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(planned, JSON.parse(cli.stdout));
  assert.deepEqual(planned, { program: "echo", mode: "fleet", placement: "fleet",
    reason: "The scheduler selects a ready provider with capacity. The guest runs on a copy of the project on its own disk and its writes are discarded.",
    filesystem: "stock Linux", files: [{ source: await realpath(project), at: "/workspace", mode: "copy" }], network: "direct",
    access: "copy", verification: "unchecked", deadlineMs: 60_000,
    requested: { cpus: 2, memoryMiB: 256 }, cwd: "/workspace", tracked: true });
  assert.deepEqual((await fabric.plan("echo", [], { ...options, live: true })).files, [{ source: await realpath(project), at: "/workspace", mode: "rw" }]);
  assert.doesNotMatch(JSON.stringify(planned), /secret-argument|hunter2/);
  const prefix = ["run", "test"];
  const task = fabric.task("npm", prefix, { placement: { on: "box" } });
  prefix[0] = "changed";
  assert.deepEqual(await task.plan(["--", "x"]), await fabric.plan("npm", ["run", "test", "--", "x"], { placement: { on: "box" } }));
  assert.equal((await task.plan()).placement, "box");
  assert.deepEqual(await fabric.plan("echo", [], { project: false, placement: "portable" }), { program: "echo", mode: "portable",
    placement: "portable", reason: "Running on this machine in a Linux guest.", filesystem: "stock Linux", files: [], network: "isolated",
    access: "none", platform: "linux/arm64", verification: "unchecked", requested: {}, tracked: true });
  await writeFile(join(project, "prompt.txt"), "hello");
  const fed = { project: false, placement: "portable", inputs: { prompt: "prompt.txt", model: join(project, "prompt.txt") } } as const;
  assert.deepEqual((await fabric.plan("cat", [], fed)).files, [
    { source: join(project, "prompt.txt"), at: "/fabric/inputs/prompt", mode: "ro" },
    { source: join(project, "prompt.txt"), at: "/fabric/inputs/model", mode: "ro" },
  ]);
  await assert.rejects(fabric.plan("cat", [], { ...fed, inputs: { prompt: "absent.txt" } }), /--input found no file at /);
  await assert.rejects(fabric.plan("cat", [], { ...fed, placement: "distributed" }), /--input reaches one guest/);
  await assert.rejects(fabric.plan("echo", [], { placement: "portable", memoryMiB: 0 }), /--memory-mib needs a whole number/);
  assert.throws(() => fabric.plan("echo", ["a\0"]), TypeError);
  const reason = new Error("No plan");
  await assert.rejects(fabric.plan("echo", [], { signal: AbortSignal.abort(reason) }), error => error === reason);
  await assert.rejects(task.plan([], { signal: AbortSignal.abort(reason) }), error => error === reason);
  assert.deepEqual(await readdir(folder), ["project"]);
});

test("a run plan from the CLI must have exactly the documented fields and values", () => {
  const valid = { program: "echo", mode: "span", placement: "span", members: ["a", "b"], reason: "Distributed.", filesystem: "stock Linux",
    files: [{ source: "/p", at: "/workspace", mode: "rw" }], access: "rw", network: "isolated", requested: { cpus: 1 },
    deadlineMs: 60_000, verification: "unchecked", cwd: "/workspace", tracked: true };
  assert.deepEqual(parseRunPlan(JSON.stringify(valid)), valid);
  const invalid: [string, unknown][] = [
    ["extra field", { ...valid, argv: ["echo"] }],
    ["missing reason", { ...valid, reason: undefined }],
    ["unknown mode", { ...valid, mode: "cluster" }],
    ["untracked", { ...valid, tracked: false }],
    ["file mode", { ...valid, files: [{ source: "/p", at: "/w", mode: "rx" }] }],
    ["extra file field", { ...valid, files: [{ source: "/p", at: "/w", mode: "ro", owner: "me" }] }],
    ["zero CPUs", { ...valid, requested: { cpus: 0 } }],
    ["fractional memory", { ...valid, requested: { memoryMiB: 1.5 } }],
    ["extra size", { ...valid, requested: { gpus: 1 } }],
    ["member type", { ...valid, members: [1] }],
    ["network", { ...valid, network: "open" }],
    ["platform", { ...valid, platform: "macos/arm64" }],
    ["duration", { ...valid, timeoutMs: 0 }],
    ["unchecked rows", { ...valid, eligibility: [] }],
    ["empty snapshot", { ...valid, verification: "snapshot", eligibility: [] }],
    ["missing fit", { ...valid, verification: "snapshot", eligibility: [{ id: "a", name: "a", verdict: "available", sampledAt: 1 }] }],
    ["unknown capacity", { ...valid, verification: "snapshot", eligibility: [{ id: "a", name: "a", verdict: "unknown", why: "Offline", availableJobs: 0 }] }],
    ["array", [valid]],
  ];
  for (const [name, plan] of invalid) assert.throws(() => parseRunPlan(JSON.stringify(plan)), /Invalid run plan/, name);
  assert.throws(() => parseRunPlan("{\"program\":"), /Invalid run plan/);
  assert.throws(() => parseRunPlan(JSON.stringify(valid) + "\n" + JSON.stringify(valid)), /Invalid run plan/);
});

test("a task can retain independent outcomes after an output callback fails without replaying the failed input", async t => {
  const home = await scratch(t);
  await using fabric = createFabric({ home });
  const failure = new Error("output consumer stopped");
  let fail = true;
  // This size produces CLI stderr before a job or a guest is created.
  const task = fabric.task("echo", { placement: "portable", memoryMiB: 0, onStderr() {
    if (fail) { fail = false; throw failure; }
  } });
  const [first, second] = await task.mapSettled([["one"], ["two"]], { concurrency: 1 });
  assert.deepEqual(first, { status: "rejected", reason: failure });
  assert.ok(second?.status === "fulfilled");
  assert.equal(second.value.exitCode, 2);
  assert.match(second.value.stderr.toString(), /memory-mib/);
  assert.equal(second.value.id, undefined);
  assert.deepEqual(await fabric.jobs(), []);
});

test("scoped files preserve caller bytes, stream past the capture limit and release a blocked reader on disposal", async t => {
  const home = await scratch(t);
  await using fabric = createFabric({ home });
  const env = await fabric.environments.create("files", { backend: "wasm", cpus: 1, memoryMiB: 128 });
  const text = "\ufeffcafé\n";
  await env.files.write("note", text);
  assert.equal(await env.files.readText("note"), text);
  await assert.rejects(env.files.write("../note", "bad"), /relative file path/);
  const bytes = Buffer.alloc((1 << 20) + 17, 255);
  const writing = env.files.write("bytes", bytes);
  bytes.fill(0);
  await writing;
  await assert.rejects(env.files.read("bytes"), /files.stream/);
  const chunks: Buffer[] = [];
  await env.files.stream("bytes", chunk => { chunks.push(Buffer.from(chunk)); });
  assert.deepEqual(Buffer.concat(chunks), Buffer.alloc(bytes.length, 255));
  await env.files.write("invalid", Buffer.of(255));
  await assert.rejects(env.files.readText("invalid"), /utf-8/i);
  await env.snapshot("saved");
  const rows = await fabric.environments.list();
  assert.deepEqual(rows.map(({ name, kind, state, backend, cpus, memoryMiB }) => [name, kind, state, backend, cpus, memoryMiB]),
    [["files", "environment", "stopped", "wasm", 1, 128], ["saved", "snapshot", "snapshot", "wasm", 1, 128]]);
  assert.notEqual(rows[0]!.id, rows[1]!.id);
  const reading = Promise.withResolvers<void>();
  const pending = env.files.stream("bytes", () => {
    reading.resolve();
    return new Promise<void>(() => {});
  });
  await Promise.race([reading.promise, pending.then(() => assert.fail("The file did not stream."))]);
  const cancelled = assert.rejects(pending, /client closed/);
  await Promise.all([fabric.close(), fabric.close(), cancelled]);
  await assert.rejects(env.remove(), /client closed/);
  await using reopened = createFabric({ home });
  assert.equal(await reopened.environments.get("files").files.readText("note"), text);
});

test("coding agents can discover tools and receive an error for a job from another session", async t => {
  const home = await scratch(t);
  await using client = createFabric({ home });
  const input = new PassThrough(), output = new PassThrough();
  const stop = new AbortController();
  const session = serveAgent(client, input, output, stop.signal);
  let n = 0;
  const send = (method: string, params: object) => {
    const next = Promise.withResolvers<object>();
    output.once("data", chunk => next.resolve(JSON.parse(chunk.toString())));
    input.write(JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }) + "\n");
    return next.promise;
  };
  try {
    assert.match(JSON.stringify(await send("initialize", { protocolVersion: "2025-06-18" })), /2025-06-18/);
    const tools = JSON.stringify(await send("tools/list", {}));
    assert.match(tools, /fabric_run/);
    assert.doesNotMatch(tools, /fabric_read|fabric_write/);
    const confused = await send("tools/call", { name: "fabric_run", arguments: { command: "echo", environment: "wrong" } });
    assert.match(JSON.stringify(confused), /Unexpected argument environment/);
    const denied = await send("tools/call", { name: "fabric_job", arguments: { id: "someone-else" } });
    assert.match(JSON.stringify(denied), /does not own that job/);
  } finally { input.end(); await session; output.destroy(); }
});

test("agent cancellation keeps the job inspectable and a broken output pipe cancels pending CLI work", async t => {
  const home = await scratch(t);
  await using client = createFabric({ home });
  const env = await client.environments.create("work");
  // Hold startup after the CLI has created its job and before it needs an enrolled provider.
  using held = requireLock(join(home, "environments", "environment-work", "operation.sqlite"), "test operation lock");
  const submit = env.submit;
  let started = Promise.withResolvers<ReturnType<typeof submit>>();
  env.submit = (...args) => {
    const job = submit(...args);
    started.resolve(job);
    return job;
  };
  client.environments.get = () => env;
  const input = new PassThrough(), output = new PassThrough();
  const session = serveAgent(client, input, output, t.signal, "work");
  const send = (method: string, params: object, id?: number) =>
    input.write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
  const request = async (method: string, params: object, id: number) => {
    const next = Promise.withResolvers<string>();
    output.once("data", chunk => next.resolve(chunk.toString()));
    send(method, params, id);
    const line = await next.promise;
    assert.equal(JSON.parse(line).id, id);
    return line;
  };
  const run = { name: "fabric_run", arguments: { command: "cat", stdin: "hello" } };
  try {
    await request("initialize", {}, 1);
    send("tools/call", run, 2);
    const first = await started.promise;
    const id = await first.id;
    const list = { name: "fabric_jobs" };
    assert.ok((await request("tools/call", list, 3)).includes(id));
    send("notifications/cancelled", { requestId: 2 });
    await assert.rejects(first.result, /Agent request cancelled/);
    assert.match(await request("tools/call", { name: "fabric_job", arguments: { id } }, 4), /cancelled/);
    started = Promise.withResolvers<ReturnType<typeof submit>>();
    send("tools/call", run, 5);
    const second = await started.promise;
    const secondId = await second.id;
    output.destroy();
    await assert.rejects(second.result, /Agent connection closed/);
    await session;
    assert.equal((await client.inspect(secondId)).state, "cancelled");
  } finally {
    input.end();
    output.destroy();
    await session;
  }
});
