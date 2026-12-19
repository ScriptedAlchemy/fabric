import "./private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { PeerJobClient } from "@fabric/client/peer-jobs";
import { createWorkspaceServer } from "@fabric/provider/workspace-provider";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { MembershipError } from "@fabric/provider/membership-store";
import { parseJobOutcome } from "@fabric/contract";
import { encodePeerJobPieces, encodePeerJobReply, parsePeerJobStart, peerJobControl, peerJobPieces, peerJobRecordReader, peerOperation } from "@fabric/contract/peer";
import { PeerSessions } from "@fabric/peer";
import { doneOutcome, guestReceipt, processReceipt } from "../packages/contract/test/fixtures.ts";

const token = "w".repeat(43);
const otherProvider = `SHA256:${"b".repeat(64)}`;
const timeout = 10_000;

/** Yields until `ready()` holds, and stops when the test does. */
async function until(t, ready) {
  while (!ready()) {
    t.signal.throwIfAborted();
    await nextTurn();
  }
}

function job(command, args = []) {
  return { isolation: "process", where: { kind: "workspace", cwd: "/workspace/project" }, command, args };
}

/** Serves peer sessions on `server` with `handle`, and returns a job client holding the same TLS identity. */
async function listen(t, server, identity, handle) {
  const calls = [];
  const peers = new PeerSessions({ key: identity, localLinks: [], provider: identity.id, admit: async () => true,
    handle(session, frame, body, signal) {
      if (frame.operation === peerOperation.job) calls.push(frame.handle === peerJobControl.cancel ? "cancel" : "start");
      return handle(session, frame, body, signal);
    } });
  server.on("upgrade", (request, socket, head) => { void peers.accept(request, socket, head); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const jobs = new PeerJobClient({ key: identity });
  t.after(async () => {
    jobs.close();
    peers.close();
    server.cancelJobs?.();
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  const target = { id: identity.id, url: `https://127.0.0.1:${server.address().port}` };
  return { jobs, target, calls, run: (program, options) => jobs.runWorkspace(target, token, program, options) };
}

async function identityIn(t) {
  const root = await mkdtemp(join(tmpdir(), "fabric-workspace-stream-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, identity: await providerIdentity(join(root, "identity")) };
}

async function workspace(t) {
  const { root, identity } = await identityIn(t);
  const membership = {
    route: async () => false,
    authorize(peer, grant) {
      if (grant !== token) throw new MembershipError(401, "A workspace grant is required");
      if (peer !== identity.id) throw new MembershipError(403, "The workspace grant requires its TLS identity");
      return identity.id;
    },
  };
  const server = await createWorkspaceServer({ membership, providerId: identity.id, name: "workspace-host",
    tls: { cert: identity.cert, key: identity.key, requestCert: true, rejectUnauthorized: false },
    workspaces: { project: root },
  });
  const connection = await listen(t, server, identity, (session, frame, body, signal) => server.handlePeer(session, frame, body, signal));
  return { ...connection, root, server, identity };
}

/** A provider whose job calls `script` answers. */
async function scripted(t, script, { cancel = () => ({}) } = {}) {
  const { identity } = await identityIn(t);
  const server = createServer({ cert: identity.cert, key: identity.key, requestCert: true, rejectUnauthorized: false });
  const connection = await listen(t, server, identity, async (session, frame, body) => {
    if (frame.operation !== peerOperation.job) return {};
    if (frame.handle === peerJobControl.cancel) return cancel();
    const start = parsePeerJobStart(body);
    assert.ok(start.ok);
    const raw = body => session.frames.exchange({ operation: peerOperation.jobEvent, stream: session.frames.newStream(),
      handle: frame.stream, body }, session.frames.signal);
    return script({ start: start.value, send: records => raw(encodePeerJobPieces(records.flatMap(peerJobPieces))), raw, session });
  });
  return { ...connection, identity };
}

test("a workspace job authenticates and streams one real process on a peer session", { timeout, skip: process.platform === "win32" }, async t => {
  const { jobs, target, run, root, identity, calls } = await workspace(t);
  const program = job("/bin/sh", ["-c", "printf x >> count; printf 'π'; printf diagnostic >&2; exit 7"]);
  await assert.rejects(jobs.runWorkspace(target, "x".repeat(43), program), { status: 401 });
  const elsewhere = await jobs.runWorkspace({ ...target, id: otherProvider }, token, program);
  assert.equal(elsewhere.status, "unknown", "a provider with another TLS identity never receives the job");

  const events = [];
  const result = await run(program, { onEvent: event => events.push(event) });
  assert.deepEqual({ status: result.status, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr },
    { status: "done", exitCode: 7, stdout: "π", stderr: "diagnostic" });
  assert.deepEqual(result.truncated, { stdout: false, stderr: false });
  assert.deepEqual(result.receipt.provider, { id: identity.id, name: "workspace-host" });
  assert.equal(result.receipt.kind, "process");
  assert.equal(result.receipt.cwd, "/workspace/project");
  assert.deepEqual(result.receipt.transfers, [
    { kind: "job", protocol: "tls", links: [{ sender: "127.0.0.1", receiver: "127.0.0.1" }] },
  ]);
  assert.deepEqual(events[0], { type: "accepted", job: result.receipt.job, provider: identity.id });
  assert.equal(events.at(-1).type, "stopped");
  for (const [stream, text] of [["stdout", "π"], ["stderr", "diagnostic"]]) {
    const chunks = events.slice(1, -1).filter(event => event.type === "output" && event.stream === stream);
    assert.ok(chunks.every(event => event.data instanceof Uint8Array), "output arrives as bytes");
    assert.equal(Buffer.concat(chunks.map(event => event.data)).toString(), text);
  }
  assert.equal(await readFile(join(root, "count"), "utf8"), "x");
  assert.deepEqual(calls, ["start", "start"]);
});

test("a workspace job cancels the accepted process and waits for its cleanup", { timeout, skip: process.platform === "win32" }, async t => {
  const { run, server, root, calls } = await workspace(t);
  const program = job(process.execPath, ["-e", `
    const { writeFileSync } = require('node:fs');
    process.on('SIGTERM', () => { writeFileSync('cleaned', 'yes'); process.exit(0); });
    setInterval(() => {}, 1000);
    process.stdout.write('ready');
  `]);
  const controller = new AbortController();
  const reason = new Error("cancel requested");
  await assert.rejects(run(program, { signal: controller.signal, onEvent(event) {
    if (event.type === "output") controller.abort(reason);
  } }), error => error === reason);
  assert.equal(await readFile(join(root, "cleaned"), "utf8"), "yes");
  assert.equal(server.active.size, 0);
  assert.deepEqual(calls, ["start", "cancel"]);

  await assert.rejects(run(program, { signal: AbortSignal.abort(reason) }), error => error === reason);
  assert.deepEqual(calls, ["start", "cancel"]);
});

test("a workspace job cancelled before admission cancels its stream", { timeout }, async t => {
  const submitted = Promise.withResolvers();
  const { run, calls } = await scripted(t, () => {
    submitted.resolve();
    return new Promise(() => {});
  });
  const controller = new AbortController();
  const reason = new Error("cancel before acceptance");
  const running = run(job("unused"), { signal: controller.signal });
  await submitted.promise;
  controller.abort(reason);
  await assert.rejects(running, error => error === reason);
  await until(t, () => calls.length >= 2);
  assert.deepEqual(calls, ["start", "cancel"]);
});

test("a workspace deadline is killed even when the process handles SIGTERM and exits zero", { timeout, skip: process.platform === "win32" }, async t => {
  const { run, server } = await workspace(t);
  const program = job(process.execPath, ["-e", `
    process.on('SIGTERM', () => { require('node:fs').writeSync(1, 'handled'); process.exit(0); });
    setInterval(() => {}, 1000);
  `]);
  const result = await run({ ...program, timeoutMs: 1000 });
  assert.equal(result.stdout, "handled");
  assert.equal(result.status, "killed");
  assert.equal(result.signal, "SIGTERM");
  assert.equal(server.active.size, 0);
});

for (const [name, receipt] of [["guest receipt", guestReceipt], ["another workspace path", processReceipt]]) {
  test(`a workspace job rejects a valid outcome for ${name}`, { timeout }, async t => {
    const { run } = await scripted(t, ({ start, send, session }) => {
      const parsed = parseJobOutcome({ ...doneOutcome, receipt: { ...receipt, job: start.id, provider: { id: session.peer, name: "peer" } } });
      assert.equal(parsed.ok, true);
      setImmediate(() => void send([{ kind: "event", event: { type: "accepted", job: start.id, provider: session.peer } },
        { kind: "outcome", outcome: parsed.value }]));
      return { body: encodePeerJobReply({ admitted: true }) };
    });
    await assert.rejects(run(job("unused")), { name: "ProviderProtocolError" });
  });
}

/** A submitter that holds its acknowledgement of the first batch carrying output until `release`. */
async function slowSubmitter(t, target, identity, program) {
  const batches = [];
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const read = peerJobRecordReader();
  let holding = false;
  const client = new PeerSessions({ key: identity, localLinks: [], admit: async () => false,
    async handle(_session, frame, body) {
      const records = read(body);
      assert.ok(records.ok);
      batches.push(records.value);
      if (!holding && records.value.some(record => record.kind === "output")) {
        holding = true;
        held.resolve();
        await release.promise;
      }
      const outcome = records.value.find(record => record.kind === "outcome");
      if (outcome) finished.resolve(outcome.outcome);
      return {};
    } });
  t.after(() => client.close());
  const session = await client.connect(target, AbortSignal.timeout(timeout));
  const stream = session.frames.newStream();
  const reply = await session.frames.exchange({ operation: peerOperation.job, stream, handle: peerJobControl.start,
    body: Buffer.from(JSON.stringify({ kind: "workspace", id: crypto.randomUUID(), grant: token, job: program, mountGrants: [] })) },
  AbortSignal.timeout(timeout));
  assert.deepEqual(JSON.parse(reply), { admitted: true });
  const cancel = () => session.frames.exchange({ operation: peerOperation.job, stream, handle: peerJobControl.cancel }, AbortSignal.timeout(timeout));
  return { batches, held: held.promise, release: release.resolve, finished: finished.promise, cancel };
}

test("workspace output waits for the submitter's acknowledgement and arrives complete", { timeout, skip: process.platform === "win32" }, async t => {
  const { target, identity } = await workspace(t);
  const size = 16 * 1024 * 1024;
  const submitter = await slowSubmitter(t, target, identity,
    job(process.execPath, ["-e", `process.stdout.end(Buffer.alloc(${size}, 'x'))`]));
  await submitter.held;
  const pending = submitter.batches.length;
  assert.ok(submitter.batches.at(-1).some(record => record.kind === "output"));
  for (let turn = 0; turn < 20; turn++) await nextTurn();
  assert.equal(submitter.batches.length, pending, "no batch is sent while one is unacknowledged");
  submitter.release();
  const outcome = await submitter.finished;
  assert.equal(outcome.exitCode, 0);
  const output = Buffer.concat(submitter.batches.flat().filter(record => record.kind === "output").map(record => record.data));
  assert.equal(output.length, size);
  assert.ok(output.equals(Buffer.alloc(size, "x")));
});

test("cancellation releases a workspace whose submitter does not acknowledge its output", { timeout, skip: process.platform === "win32" }, async t => {
  const { target, identity, server, root } = await workspace(t);
  const submitter = await slowSubmitter(t, target, identity, job(process.execPath, ["-e", `
    process.on('SIGTERM', () => setTimeout(() => { require('node:fs').writeFileSync('stopped', 'yes'); process.exit(0); }, 50));
    process.stdout.write(Buffer.alloc(8 * 1024 * 1024, 'x'));
    setInterval(() => {}, 1000);
  `]));
  await submitter.held;
  await submitter.cancel();
  await until(t, () => !server.active.size);
  assert.equal(await readFile(join(root, "stopped"), "utf8"), "yes");
  submitter.release();
  assert.equal((await submitter.finished).status, "killed");
});

for (const [name, script, status] of [
  ["the session closes before admission", ({ session }) => { session.frames.close(); return new Promise(() => {}); }, "unknown"],
  ["the session closes after admission", ({ session }) => {
    setImmediate(() => session.frames.close());
    return { body: encodePeerJobReply({ admitted: true }) };
  }, "lost"],
  ["the reply is malformed", () => ({ body: Buffer.from('{"admitted":"yes"}') }), "unknown"],
]) {
  test(`a workspace job is ${status} when ${name}`, { timeout }, async t => {
    const { run, identity, calls } = await scripted(t, script);
    const outcome = await run(job("unused"));
    assert.equal(outcome.status, status);
    assert.equal(outcome.provider, identity.id);
    if (name === "the reply is malformed") {
      await until(t, () => calls.length >= 2);
      assert.deepEqual(calls, ["start", "cancel"], "a job the reply may have admitted is cancelled");
    }
  });
}

test("a workspace job is lost when its records are malformed after admission", { timeout }, async t => {
  const { run } = await scripted(t, ({ raw }) => {
    setImmediate(() => void raw(Buffer.from([9, 0, 0, 0, 0])).catch(() => {}));
    return { body: encodePeerJobReply({ admitted: true }) };
  });
  const outcome = await run(job("unused"));
  assert.equal(outcome.status, "lost");
  assert.match(outcome.reason, /Invalid job records/);
});

test("a submission the provider has not answered leaves other jobs on its session running", { timeout }, async t => {
  const outcomes = new Map();
  const { run } = await scripted(t, ({ start, send, session }) => {
    if (start.job.command === "slow") return new Promise(() => {});
    const outcome = parseJobOutcome({ ...doneOutcome, receipt: { ...processReceipt, job: start.id, cwd: "/workspace/project",
      provider: { id: session.peer, name: "peer" } } }).value;
    outcomes.set(start.job.command, () => send([{ kind: "outcome", outcome }]));
    return { body: encodePeerJobReply({ admitted: true }) };
  });
  const controller = new AbortController();
  const slow = run(job("slow"), { signal: controller.signal });
  const healthy = run(job("healthy"));
  await until(t, () => outcomes.has("healthy"));
  await outcomes.get("healthy")();
  assert.equal((await healthy).status, "done");
  controller.abort(new Error("done waiting"));
  await assert.rejects(slow, /done waiting/);
});

test("excess records before admission cancel only their submission", { timeout }, async t => {
  const finishHealthy = Promise.withResolvers();
  const lateReply = Promise.withResolvers();
  const { run, calls, jobs, target } = await scripted(t, async ({ start, send, session }) => {
    if (start.job.command === "healthy") {
      const outcome = parseJobOutcome({ ...doneOutcome, receipt: { ...processReceipt, job: start.id, cwd: "/workspace/project",
        provider: { id: session.peer, name: "peer" } } }).value;
      finishHealthy.resolve(() => send([{ kind: "outcome", outcome }]));
      return { body: encodePeerJobReply({ admitted: true }) };
    }
    for (let i = 0; i < 9; i++) await send([{ kind: "output", stream: "stdout", data: Buffer.from("early") }]);
    return lateReply.promise;
  });
  const healthy = run(job("healthy"));
  const sendOutcome = await finishHealthy.promise;
  const session = await jobs.sessions.connect(target, t.signal);
  const events = [];
  const failed = await run(job("early"), { onEvent: event => events.push(event) });
  assert.equal(failed.status, "unknown");
  assert.match(failed.reason, /records without admitting/);
  assert.deepEqual(events, []);
  await until(t, () => calls.includes("cancel"));
  lateReply.resolve({ body: encodePeerJobReply({ admitted: true }) });
  await sendOutcome();
  assert.equal((await healthy).status, "done");
  assert.equal(session.frames.signal.aborted, false);
});

test("a refusal discards early records without delivering events", { timeout }, async t => {
  const { run, calls } = await scripted(t, async ({ send }) => {
    await send([{ kind: "output", stream: "stdout", data: Buffer.from("early") }]);
    return { body: encodePeerJobReply({ refused: { status: 409, name: "Busy", message: "busy", host: "peer" } }) };
  });
  const events = [];
  await assert.rejects(run(job("unused"), { onEvent: event => events.push(event) }), { status: 409 });
  assert.deepEqual(events, []);
  assert.deepEqual(calls, ["start"]);
});

test("unanswered start and cancellation calls release the client's idle session", { timeout }, async t => {
  const started = Promise.withResolvers();
  const { run, calls, jobs, target } = await scripted(t, () => {
    started.resolve();
    return new Promise(() => {});
  }, { cancel: () => new Promise(() => {}) });
  const controller = new AbortController();
  const result = run(job("unused"), { signal: controller.signal });
  await started.promise;
  const session = await jobs.sessions.connect(target, t.signal);
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  await until(t, () => calls.includes("cancel"));
  assert.equal(session.frames.idle, true);
});

test("records written before the admission reply reach the caller after it, and a cancel from them wins", { timeout }, async t => {
  const { jobs, target } = await scripted(t, ({ start, send, session }) => {
    const outcome = parseJobOutcome({ ...doneOutcome, receipt: { ...processReceipt, job: start.id, cwd: "/workspace/project",
      provider: { id: session.peer, name: "peer" } } }).value;
    void send([{ kind: "event", event: { type: "accepted", job: start.id, provider: session.peer } }, { kind: "outcome", outcome }]);
    return { body: encodePeerJobReply({ admitted: true }) };
  });
  const order = [];
  const controller = new AbortController();
  const result = await jobs.submit(target, { kind: "workspace", id: crypto.randomUUID(), grant: token, job: job("unused"), mountGrants: [] },
    { signal: controller.signal, onAdmitted: () => order.push("admitted"), onEvent: event => {
      order.push(event.type);
      controller.abort();
    } });
  assert.deepEqual(order, ["admitted", "accepted"]);
  assert.deepEqual(result, { cancelled: true });
});
