import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createWorkspaceClient } from "@fabric/client/workspace-client";
import { providerFixture } from "./provider-fixture.mjs";

const posix = { skip: process.platform === "win32" };

const processJob = (command, args = [], options = {}) => ({ isolation: "process", command, args,
  where: { kind: "workspace", cwd: "/workspace/project" }, ...options });

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-workspace-test-"));
  const workspace = join(directory, "project");
  await mkdir(join(workspace, "nested"), { recursive: true });
  const provider = await providerFixture(t, { directory, workspaces: { project: workspace }, startGuest: null,
    guestBackends: [], host: { name: "worker" }, limits: { maxCpus: 4, concurrency: 1 } });
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { ...provider, workspace: await realpath(workspace),
    client: createWorkspaceClient(provider.url, { token: provider.token, providerId: provider.key.id, fetch: provider.fetch }) };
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
  const { client, workspace, url, key, fetch } = host;
  await assert.rejects(createWorkspaceClient(url, { token: "wrong", providerId: key.id, fetch }).runJob(processJob("true")), { status: 401 });
  const { capabilities, offer } = await host.view();
  assert.equal(capabilities.name, "worker");
  assert.equal(offer.freeCores, 4);
  assert.deepEqual(capabilities.workspaces, ["project"]);
  const output = { stdout: "", stderr: "" };
  const result = await client.runJob(processJob(process.execPath, ["-e", `
    const { readFileSync } = require("node:fs");
    console.log(process.cwd());
    console.log(readFileSync(0).toString("hex"));
    console.log(process.env.WORKSPACE_TEST_SECRET);
    console.error(process.env.JOB_VALUE);
    process.exitCode = 7;
  `], {
    where: { kind: "workspace", cwd: "/workspace/project/nested" },
    input: { base64: Buffer.from([0, 255, 7]).toString("base64") }, env: { JOB_VALUE: "démo" },
  }), { onEvent(event) { if (event.type === "output") output[event.stream] += Buffer.from(event.chunk.base64, "base64").toString(); } });
  assert.equal(result.exitCode, 7);
  assert.equal(result.status, "done");
  assert.equal(output.stdout, `${join(workspace, "nested")}\n00ff07\nundefined\n`);
  assert.equal(output.stderr, "démo\n");
});

test("workspace provider rejects unmounted roots, cwd escapes and user switches", posix, async t => {
  const { client, workspace, directory } = await fixture(t);
  await symlink(directory, join(workspace, "outside"));
  const run = (cwd, options) => client.runJob(processJob("true", [], { where: { kind: "workspace", cwd }, ...options }));
  await assert.rejects(run(undefined), /cwd|Expected/i);
  await assert.rejects(run("/workspace/missing"), /No configured workspace/);
  await assert.rejects(run("/workspace/project/.."), /workspace|path/i);
  await assert.rejects(run("/workspace/project/outside"), /outside workspace project/);
  await assert.rejects(run("/workspace/project", { user: "root" }), /user|field/i);
  await assert.rejects(client.runJob(processJob("/does-not-exist")), { code: "ENOENT" });
});

test("disconnect terminates the running job and its descendants before releasing capacity", { ...posix, timeout: 5000 }, async t => {
  const { client, server, workspace } = await fixture(t);
  const controller = new AbortController();
  const grandchild = `
    const { writeFileSync } = require("node:fs");
    process.on("SIGTERM", () => { writeFileSync("term", "received"); process.exit(0); });
    console.log("ready");
    setInterval(() => {}, 1000);
  `;
  const parent = `
    require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "inherit" });
    setInterval(() => {}, 1000);
  `;
  let stdout = "";
  try {
    await assert.rejects(client.runJob(processJob(process.execPath, ["-e", parent]), {
      signal: controller.signal,
      onEvent(event) {
        if (event.type !== "output" || event.stream !== "stdout") return;
        stdout += Buffer.from(event.chunk.base64, "base64").toString();
        if (stdout.includes("ready\n")) controller.abort();
      },
    }), { name: "AbortError" });
  } finally { controller.abort(); }
  const deadline = AbortSignal.timeout(3000);
  while (server.active.size) await delay(10, undefined, { signal: deadline });
  assert.equal(await readFile(join(workspace, "term"), "utf8"), "received");
  const result = await client.runJob(processJob(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"]));
  assert.equal(result.status, "killed");
  assert.equal(result.signal, "SIGTERM");
});

test("a workspace command can run after cancellation has completed process cleanup", { ...posix, timeout: 5000 }, async t => {
  const { client, server } = await fixture(t);
  const controller = new AbortController();
  const ready = Promise.withResolvers();
  const first = assert.rejects(client.runJob(processJob(process.execPath, ["-e", `
    process.on("SIGTERM", () => setTimeout(() => process.exit(0), 100));
    console.log("ready");
    setInterval(() => {}, 1000);
  `]), { signal: controller.signal, onEvent(event) {
    if (event.type === "output" && Buffer.from(event.chunk.base64, "base64").toString().includes("ready")) ready.resolve();
  } }), { name: "AbortError" });
  await ready.promise;
  controller.abort();
  await first;
  assert.equal(server.active.size, 0);
  const next = await client.runJob(processJob(process.execPath, ["-e", "process.exit(17)"]));
  assert.equal(next.status, "done");
  assert.equal(next.exitCode, 17);
});
