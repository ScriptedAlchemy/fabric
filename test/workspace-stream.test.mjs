import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connect } from "@fabric/client/connect";
import { createWorkspaceServer } from "@fabric/provider/workspace-provider";

const token = "workspace-stream-test-token";
const providerId = `SHA256:${"a".repeat(64)}`;
const otherProvider = `SHA256:${"b".repeat(64)}`;
const authorization = `Bearer ${token}`;
const timeout = 10_000;

function job(command, args = []) {
  return { isolation: "process", where: { kind: "workspace", cwd: "/workspace/project" }, command, args };
}

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.cancelJobs?.();
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const requests = [];
  server.prependListener("request", ({ method, url, headers }) => {
    if (url.startsWith("/v1/jobs/")) requests.push({ method, url, authorization: headers.authorization });
  });
  return { origin, client: connect(origin, { token, providerId }), requests };
}

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), "fabric-workspace-stream-"));
  const server = await createWorkspaceServer({ token, providerId, name: "workspace-host", workspaces: { project: root } });
  const connection = await listen(t, server);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { ...connection, root };
}

test("runJob authenticates and streams one real workspace process", { timeout, skip: process.platform === "win32" }, async t => {
  const { client, origin, root, requests } = await workspace(t);
  const program = job("/bin/sh", ["-c", "printf x >> count; printf 'π'; printf diagnostic >&2; exit 7"]);
  await assert.rejects(connect(origin, { token: "wrong", providerId }).runJob(program), { status: 401 });
  await assert.rejects(connect(origin, { token, providerId: otherProvider }).runJob(program), { status: 404 });

  const events = [];
  const result = await client.runJob(program, { onEvent: event => events.push(event) });
  assert.deepEqual({ status: result.status, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr },
    { status: "done", exitCode: 7, stdout: "π", stderr: "diagnostic" });
  assert.deepEqual(result.truncated, { stdout: false, stderr: false });
  assert.deepEqual(result.receipt.provider, { id: providerId, name: "workspace-host" });
  assert.equal(result.receipt.kind, "process");
  assert.equal(result.receipt.cwd, "/workspace/project");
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
  const { client, root, requests } = await workspace(t);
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
  assert.equal((await client.advert()).active, 0);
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
