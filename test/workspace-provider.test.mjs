import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "../federation/fabric/client.mjs";
import { createWorkspaceServer } from "../federation/fabric/workspace-provider.mjs";
import { openWorkspace } from "../federation/fabric/workspace-session.mjs";

const token = "workspace-test-token-123";
const posix = { skip: process.platform === "win32" };

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-workspace-test-"));
  let server;
  t.after(async () => {
    server?.cancelJobs();
    await server?.[Symbol.asyncDispose]();
    await rm(directory, { recursive: true, force: true });
  });
  const workspace = join(directory, "project");
  await mkdir(join(workspace, "nested"), { recursive: true });
  server = await createWorkspaceServer({ token, name: "worker", workspaces: { project: workspace }, cpus: 4 });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  return { client: connect(url, { token }), url, server, workspace: await realpath(workspace), directory };
}

test("workspace provider advertises its mounts and runs a command with streamed output and binary input", posix, async t => {
  const previous = process.env.WORKSPACE_TEST_SECRET;
  process.env.WORKSPACE_TEST_SECRET = "provider-secret";
  let host;
  try { host = await fixture(t); }
  finally {
    if (previous === undefined) delete process.env.WORKSPACE_TEST_SECRET;
    else process.env.WORKSPACE_TEST_SECRET = previous;
  }
  const { client, workspace, url } = host;
  await assert.rejects(connect(url, { token: "wrong" }).capabilities(), { status: 401 });
  const offer = await client.capabilities();
  assert.equal(offer.backend, "workspace");
  assert.equal(offer.host, "worker");
  assert.equal(offer.freeCores, 4);
  assert.deepEqual(offer.workspaces, ["project"]);
  const output = { stdout: "", stderr: "" };
  const result = await client.run(process.execPath, ["-e", `
    const { readFileSync } = require("node:fs");
    console.log(process.cwd());
    console.log(readFileSync(0).toString("hex"));
    console.log(process.env.WORKSPACE_TEST_SECRET);
    console.error(process.env.JOB_VALUE);
    process.exitCode = 7;
  `], {
    hosts: 1, cwd: "/workspace/project/nested", input: Buffer.from([0, 255, 7]), env: { JOB_VALUE: "démo" },
    onEvent(event) { if (event.type === "output") output[event.stream] += event.data; },
  });
  assert.equal(result.exitCode, 7);
  assert.equal(result.signal, null);
  assert.equal(output.stdout, `${join(workspace, "nested")}\n00ff07\nundefined\n`);
  assert.equal(output.stderr, "démo\n");
});

test("workspace provider rejects unmounted roots, cwd escapes and user switches", posix, async t => {
  const { client, workspace, directory } = await fixture(t);
  await symlink(directory, join(workspace, "outside"));
  const run = (cwd, options) => client.run("true", [], { hosts: 1, cwd, ...options });
  await assert.rejects(run(undefined), /No configured workspace/);
  await assert.rejects(run("/workspace/missing"), /No configured workspace/);
  await assert.rejects(run("/workspace/project/.."), /outside workspace project/);
  await assert.rejects(run("/workspace/project/outside"), /outside workspace project/);
  await assert.rejects(run("/workspace/project", { user: "root" }), /member's configured user/);
  await assert.rejects(client.run("/does-not-exist", [], { hosts: 1, cwd: "/workspace/project" }), { code: "ENOENT" });
});

test("disconnect terminates the running job and its descendants before releasing capacity", { ...posix, timeout: 5000 }, async t => {
  const { client, server, workspace } = await fixture(t);
  const controller = new AbortController();
  const grandchild = `
    const { writeFileSync } = require("node:fs");
    process.on("SIGTERM", () => writeFileSync("term", "received"));
    console.log("ready");
    setInterval(() => {}, 1000);
  `;
  const parent = `
    require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "inherit" });
    setInterval(() => {}, 1000);
  `;
  let stdout = "";
  try {
    await assert.rejects(client.run(process.execPath, ["-e", parent], {
      hosts: 1, cwd: "/workspace/project", signal: controller.signal,
      onEvent(event) {
        if (event.type !== "output" || event.stream !== "stdout") return;
        stdout += event.data;
        if (stdout.includes("ready\n")) controller.abort();
      },
    }), { name: "AbortError" });
  } finally { controller.abort(); }
  const deadline = AbortSignal.timeout(3000);
  while (server.active.size) await delay(10, undefined, { signal: deadline });
  assert.equal(await readFile(join(workspace, "term"), "utf8"), "received");
  const result = await client.run(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"], {
    hosts: 1, cwd: "/workspace/project",
  });
  assert.equal(result.exitCode, 143);
  assert.equal(result.signal, "SIGTERM");
});

test("a workspace command queued after cancellation waits for the member to release capacity", { ...posix, timeout: 5000 }, async t => {
  const { client } = await fixture(t);
  const session = await openWorkspace([client]);
  const controller = new AbortController();
  const ready = Promise.withResolvers();
  const cwd = "/workspace/project";
  const first = assert.rejects(session.run(process.execPath, ["-e", `
    process.on("SIGTERM", () => setTimeout(() => process.exit(0), 100));
    console.log("ready");
    setInterval(() => {}, 1000);
  `], {
    cwd, signal: controller.signal,
    onEvent(event) { if (event.type === "output" && event.data.includes("ready")) ready.resolve(); },
  }), { name: "AbortError" });
  await ready.promise;
  controller.abort();
  const next = await session.run(process.execPath, ["-e", "process.exit(17)"], { cwd });
  await first;
  assert.equal(next.exitCode, 17);
});
