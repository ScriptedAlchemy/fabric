import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createWorkspaceClient } from "@fabric/client/workspace-client";
import { createWorkspaceServer } from "@fabric/provider/workspace-provider";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { MembershipError } from "@fabric/provider/membership-store";
import { parseJobOutcome } from "@fabric/contract";
import { pinnedRequest, tlsPeerId } from "@fabric/contract/membership-tls";
import { doneOutcome, guestReceipt, processReceipt } from "../packages/contract/test/fixtures.ts";

const token = "workspace-stream-test-token";
const providerId = `SHA256:${"a".repeat(64)}`;
const otherProvider = `SHA256:${"b".repeat(64)}`;
const authorization = `Bearer ${token}`;
const timeout = 10_000;

function job(command, args = []) {
  return { isolation: "process", where: { kind: "workspace", cwd: "/workspace/project" }, command, args };
}

async function listen(t, server, identity) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.cancelJobs?.();
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  const origin = `${identity ? "https" : "http"}://127.0.0.1:${server.address().port}`;
  const id = identity?.id ?? providerId;
  const requests = [];
  server.prependListener("request", ({ method, url, headers }) => {
    if (url.startsWith("/v1/jobs/")) requests.push({ method, url, authorization: headers.authorization });
  });
  const clientOptions = { token, providerId: id, fetch, ...(identity && { async fetch(input, init) {
    const url = new URL(input);
    assert.equal(url.origin, origin);
    const response = await pinnedRequest({ id, url: origin }, url.pathname, {
      method: init.method, headers: Object.fromEntries(new Headers(init.headers)),
      ...(typeof init.body === "string" && { body: init.body }), ...(init.signal && { signal: init.signal }),
    }, identity);
    const noBody = [204, 205, 304].includes(response.statusCode);
    if (noBody) response.resume();
    return new Response(noBody ? null : Readable.toWeb(response), { status: response.statusCode,
      headers: response.headers["content-type"] ? { "content-type": response.headers["content-type"] } : {},
    });
  } }) };
  return { origin, client: createWorkspaceClient(origin, clientOptions), clientOptions, providerId: id, requests };
}

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), "fabric-workspace-stream-"));
  const identity = await providerIdentity(join(root, "identity"));
  let origin;
  const membership = {
    origin: () => origin,
    route: async () => false,
    authorize(request) {
      if (request.headers.authorization !== authorization) throw new MembershipError(401, "A workspace grant is required");
      if (tlsPeerId(request.socket) !== identity.id) throw new MembershipError(403, "The workspace grant requires its TLS identity");
      return identity.id;
    },
  };
  const server = await createWorkspaceServer({ membership, providerId: identity.id, name: "workspace-host",
    tls: { cert: identity.cert, key: identity.key, requestCert: true, rejectUnauthorized: false },
    workspaces: { project: root },
  });
  const connection = await listen(t, server, identity);
  origin = connection.origin;
  t.after(() => rm(root, { recursive: true, force: true }));
  return { ...connection, root, server };
}

test("runJob authenticates and streams one real workspace process", { timeout, skip: process.platform === "win32" }, async t => {
  const { client, clientOptions, origin, root, providerId, requests } = await workspace(t);
  const program = job("/bin/sh", ["-c", "printf x >> count; printf 'π'; printf diagnostic >&2; exit 7"]);
  await assert.rejects(createWorkspaceClient(origin, { ...clientOptions, token: "wrong" }).runJob(program), { status: 401 });
  await assert.rejects(createWorkspaceClient(origin, { ...clientOptions, providerId: otherProvider }).runJob(program), { status: 404 });

  const events = [];
  const result = await client.runJob(program, { onEvent: event => events.push(event) });
  assert.deepEqual({ status: result.status, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr },
    { status: "done", exitCode: 7, stdout: "π", stderr: "diagnostic" });
  assert.deepEqual(result.truncated, { stdout: false, stderr: false });
  assert.deepEqual(result.receipt.provider, { id: providerId, name: "workspace-host" });
  assert.equal(result.receipt.kind, "process");
  assert.equal(result.receipt.cwd, "/workspace/project");
  assert.deepEqual(result.receipt.transfers, [
    { kind: "job", protocol: "tls", links: [{ sender: "127.0.0.1", receiver: "127.0.0.1" }] },
  ]);
  assert.deepEqual(events[0], { type: "accepted", job: result.receipt.job, provider: providerId });
  assert.equal(events.at(-1).type, "stopped");
  for (const [stream, text] of [["stdout", "π"], ["stderr", "diagnostic"]]) {
    const chunks = events.slice(1, -1).filter(event => event.type === "output" && event.stream === stream);
    assert.equal(Buffer.concat(chunks.map(event => Buffer.from(event.chunk.base64, "base64"))).toString(), text);
  }
  assert.equal(await readFile(join(root, "count"), "utf8"), "x");
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2], { method: "POST", url: `/v1/jobs/${providerId}/${result.receipt.job}`, authorization });
});

test("runJob cancels the accepted job and waits for process cleanup", { timeout, skip: process.platform === "win32" }, async t => {
  const { client, server, root, providerId, requests } = await workspace(t);
  const program = job(process.execPath, ["-e", `
    const { writeFileSync } = require('node:fs');
    process.on('SIGTERM', () => { writeFileSync('cleaned', 'yes'); process.exit(0); });
    setInterval(() => {}, 1000);
    process.stdout.write('ready');
  `]);
  const controller = new AbortController();
  const reason = new Error("cancel requested");
  let id;
  await assert.rejects(client.runJob(program, { signal: controller.signal, onEvent(event) {
    if (event.type === "accepted") id = event.job;
    if (event.type === "output") controller.abort(reason);
  } }), error => error === reason);
  assert.equal(await readFile(join(root, "cleaned"), "utf8"), "yes");
  assert.equal(server.active.size, 0);
  assert.deepEqual(requests, ["POST", "DELETE"].map(method => ({ method, url: `/v1/jobs/${providerId}/${id}`, authorization })));

  await assert.rejects(client.runJob(program, { signal: AbortSignal.abort(reason) }), error => error === reason);
  assert.equal(requests.length, 2);
});

test("runJob closes the HTTP stream on cancellation before acceptance", { timeout }, async t => {
  const submitted = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const { client, requests } = await listen(t, createServer((_request, response) => {
    response.once("close", closed.resolve);
    submitted.resolve();
  }));
  const controller = new AbortController();
  const reason = new Error("cancel before acceptance");
  const running = client.runJob(job("unused"), { signal: controller.signal });
  await submitted.promise;
  controller.abort(reason);
  await assert.rejects(running, error => error === reason);
  await closed.promise;
  assert.deepEqual(requests.map(request => request.method), ["POST"]);
});

test("runJob reports a deadline even when the process handles SIGTERM and exits zero", { timeout, skip: process.platform === "win32" }, async t => {
  const { client, server, requests } = await workspace(t);
  const program = job(process.execPath, ["-e", `
    process.on('SIGTERM', () => { require('node:fs').writeSync(1, 'handled'); process.exit(0); });
    setInterval(() => {}, 1000);
  `]);
  const result = await client.runJob({ ...program, timeoutMs: 1000 });
  assert.equal(result.stdout, "handled");
  assert.equal(result.status, "killed");
  assert.equal(result.signal, "SIGTERM");
  assert.equal(server.active.size, 0);
  assert.deepEqual(requests.map(r => r.method), ["POST"]);
});

for (const [name, receipt] of [["guest receipt", guestReceipt], ["another workspace path", processReceipt]]) {
  test(`runJob rejects a valid outcome for ${name}`, { timeout }, async t => {
    const { client, requests } = await listen(t, createServer((req, res) => {
      req.resume();
      const id = req.url.split("/").at(-1);
      const accepted = { type: "accepted", job: id, provider: providerId };
      const outcome = { ...doneOutcome, receipt: { ...receipt, job: id, provider: { id: providerId, name: "peer" } } };
      assert.equal(parseJobOutcome(outcome).ok, true);
      res.setHeader("content-type", "application/x-ndjson");
      res.end([accepted, outcome].map(frame => JSON.stringify(frame)).join("\n") + "\n");
    }));
    await assert.rejects(client.runJob(job("unused")), { name: "ProviderProtocolError" });
    assert.deepEqual(requests.map(r => r.method), ["POST"]);
  });
}

// Cork a real response to make write() reach its high-water mark regardless of OS socket buffers.
function holdOutput(server) {
  const blocked = Promise.withResolvers();
  let writesBeforeDrain = 0;
  server.prependOnceListener("request", (_req, res) => {
    const write = res.write;
    let held = false, waiting = false;
    res.write = function (line, ...args) {
      if (JSON.parse(line).type !== "output") return write.call(this, line, ...args);
      if (!held) { this.cork(); held = true; }
      if (waiting) writesBeforeDrain++;
      const ready = write.call(this, line, ...args);
      if (!ready && !waiting) {
        waiting = true;
        this.once("drain", () => { waiting = false; });
        blocked.resolve(this);
      }
      return ready;
    };
  });
  return { blocked: blocked.promise, writesBeforeDrain: () => writesBeforeDrain };
}

test("runJob waits for HTTP drain and delivers the complete workspace output", { timeout, skip: process.platform === "win32" }, async t => {
  const { client, server } = await workspace(t);
  const size = 512 * 1024;
  const program = job(process.execPath, ["-e", `process.stdout.end(Buffer.alloc(${size}, 'x'))`]);
  const pressure = holdOutput(server);
  const chunks = [];
  const onEvent = event => {
    if (event.type === "output") chunks.push(Buffer.from(event.chunk.base64, "base64"));
  };
  const running = client.runJob(program, { onEvent });
  const response = await pressure.blocked;
  await nextTurn();
  response.uncork();
  const result = await running;
  assert.equal(pressure.writesBeforeDrain(), 0);
  const received = Buffer.concat(chunks);
  assert.equal(received.length, size);
  assert.ok(received.equals(Buffer.alloc(size, "x")));
  assert.equal(result.exitCode, 0);
});

test("runJob cancellation releases a workspace even when the response cannot drain", { timeout, skip: process.platform === "win32" }, async t => {
  const { client, server, root, requests } = await workspace(t);
  const pressure = holdOutput(server);
  const program = job(process.execPath, ["-e", `
    process.on('SIGTERM', () => setTimeout(() => { require('node:fs').writeFileSync('stopped', 'yes'); process.exit(0); }, 50));
    process.stdout.write(Buffer.alloc(128 * 1024, 'x'));
    setInterval(() => {}, 1000);
  `]);
  const accepted = Promise.withResolvers();
  const controller = new AbortController();
  const running = client.runJob(program, { signal: controller.signal, onEvent(event) {
    if (event.type === "accepted") accepted.resolve();
  } });
  await Promise.all([accepted.promise, pressure.blocked]);
  controller.abort();
  await assert.rejects(running, error => error === controller.signal.reason);
  assert.equal(await readFile(join(root, "stopped"), "utf8"), "yes");
  assert.equal(server.active.size, 0);
  assert.deepEqual(requests.map(r => r.method), ["POST", "DELETE"]);
});

for (const [name, fault, status, accepted] of [
  ["socket closes before response headers", (_response, _frame, request) => request.socket.destroy(), "unknown", false],
  ["stream ends before acceptance", response => response.end(), "unknown", false],
  ["stream ends after acceptance", (response, frame) => response.end(frame), "lost", true],
  ["socket closes after acceptance", (response, frame) => response.write(frame), "lost", true],
  ["acceptance is malformed", response => response.end('{"type":"accepted"}\n'), "protocol", false],
  ["acceptance has duplicate fields", (response, frame) => response.end(frame.replace('"job":', '"job":"other","job":')), "protocol", false],
  ["acceptance names another job", (response, frame) => response.end(frame.replace(/"job":"[^"]+"/, '"job":"another-job"')), "protocol", false],
  ["acceptance names another provider", (response, frame) => response.end(frame.replace(providerId, otherProvider)), "protocol", false],
  ["acceptance repeats", (response, frame) => response.end(frame + frame), "protocol", true],
  ["frame is malformed after acceptance", (response, frame) => response.end(frame + "{\n"), "protocol", true],
]) {
  test(`runJob classifies a loopback stream when ${name}`, { timeout }, async t => {
    let stream;
    const { client, requests } = await listen(t, createServer((request, response) => {
      stream = response;
      request.resume();
      response.setHeader("content-type", "application/x-ndjson");
      const frame = JSON.stringify({ type: "accepted", job: request.url.split("/").at(-1), provider: providerId }) + "\n";
      fault(response, frame, request);
    }));
    const events = [];
    const running = client.runJob(job("unused"), { onEvent(event) {
      events.push(event);
      if (name === "socket closes after acceptance") stream.destroy();
    } });
    if (status === "protocol") await assert.rejects(running, { name: "ProviderProtocolError" });
    else {
      const outcome = await running;
      assert.equal(outcome.status, status);
      assert.equal(outcome.provider, providerId);
    }
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].authorization, authorization);
    assert.deepEqual(events, accepted ? [{ type: "accepted", job: requests[0].url.split("/").at(-1), provider: providerId }] : []);
  });
}
