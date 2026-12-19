import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { agentCommand, serveAgent } from "../src/agent-tools.ts";
import { mainModule } from "../src/build-dir.ts";

const release = { publisher: "SHA256:" + "1".repeat(64), artifactManifest: "2".repeat(64) };
const pin = `${release.publisher}@${release.artifactManifest}`;
const tasks = [
  { name: "repo.check", task: { description: "Check a change", requires: ["arm"], cpus: 2 } },
  { name: "repo.write", task: { files: "project" } },
  { name: "repo.train", task: { execution: "workspace", requires: ["cuda"] } },
];

test("a pinned agent exposes each approved task once and grants access only at startup", async t => {
  const client = {
    tasks: async () => [
      { ...release, name: "other", task: {}, artifactManifest: "3".repeat(64) },
      ...["one", "two"].flatMap(providerName => tasks.map(ad => ({ ...release, ...ad, providerName }))),
    ],
    jobs: async () => [{ id: "unrelated" }],
  };
  for (const [grant, extra] of [[{}, []], [{ project: "/example" }, ["repo.write"]], [{ workspace: "train" }, ["repo.train"]]]) {
    const input = new PassThrough(), output = new PassThrough();
    const session = serveAgent(client, input, output, t.signal, { home: "/example", pin, ...grant });
    let id = 0;
    async function request(method, params = {}) {
      const line = once(output, "data");
      input.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
      const reply = JSON.parse((await line)[0]);
      assert.equal(reply.id, id);
      return reply.result;
    }
    try {
      await request("initialize", { protocolVersion: "2025-06-18" });
      const { tools } = await request("tools/list");
      assert.deepEqual(tools.map(tool => tool.name).sort(), ["fabric_job", "fabric_jobs", "repo.check", ...extra]);
      const check = tools.find(tool => tool.name === "repo.check");
      assert.match(check.description, /arm.*2 CPUs/);
      assert.match(check.description, /Check a change/);
      assert.deepEqual(check.inputSchema.properties, { args: { type: "array", items: { type: "string" } } });
      for (const name of ["fabric_run", "fabric_read", "fabric_write", "fabric_check", "repo.write", "repo.train"]) {
        if (!extra.includes(name)) {
          const result = await request("tools/call", { name });
          assert.equal(result.isError, true);
          assert.match(result.content[0].text, /Unknown tool/);
        }
      }
      for (const args of [{ project: "." }, { workspace: "train" }, { pin }, { command: "sh" }, { args: [1] }]) {
        const result = await request("tools/call", { name: "repo.check", arguments: args });
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, /Unexpected argument|Expected a string array/);
      }
      const jobs = await request("tools/call", { name: "fabric_jobs" });
      assert.deepEqual(JSON.parse(jobs.content[0].text), []);
    } finally {
      input.end();
      await session;
      output.destroy();
    }
  }
});

test("pinned task names cannot shadow agent tools and startup grants are exclusive", async t => {
  for (const name of ["fabric_jobs", "fabric_run", "fabric_write"]) {
    const client = { tasks: async () => [{ ...release, name, task: {} }] };
    await assert.rejects(serveAgent(client, new PassThrough(), new PassThrough(), t.signal, { pin, home: "/example" }), /reserved/);
  }
  for (const options of [["--workspace", "train"], ["--pin", pin, "--environment", "dev"],
    ["--pin", pin, "--workspace", "train", "--project", "."]]) {
    await assert.rejects(agentCommand(options, t.signal), /--workspace/);
  }
});

test("only an explicit pin starts task discovery in the bundled agent", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-agent-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const input = ["initialize", "tools/list"].map((method, id) => JSON.stringify({ jsonrpc: "2.0", id, method }) + "\n").join("");
  const agent = (...args) => spawnSync(process.execPath, [mainModule, "agent", ...args], {
    env: { ...process.env, FABRIC_HOME: home, FABRIC_PIN: pin }, encoding: "utf8", input,
  });
  const ordinary = agent();
  assert.equal(ordinary.status, 0, ordinary.stderr);
  const tools = JSON.parse(ordinary.stdout.trim().split("\n")[1]).result.tools;
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["fabric_job", "fabric_jobs", "fabric_run"]);
  const explicit = agent("--pin", pin);
  assert.notEqual(explicit.status, 0);
  assert.match(explicit.stderr, /No running Fabric provider/);
  assert.equal(explicit.stdout, "");
});
