import "./private-home.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseJobOutcome } from "@fabric/contract";
import { runAcrossMountBenchmark } from "../packages/bench/src/mount-across.ts";

const payload = Buffer.alloc(1024 * 1024);
const digest = createHash("sha256").update(payload).digest("hex");
const backend = { kind: "wasm", cost: "emulated", wasmKernel: "c".repeat(64), jit: false };
const providers = [1, 2].map(index => ({
  state: "ready",
  capabilities: { id: `SHA256:${String(index).repeat(64)}`, name: `provider-${index}`, backends: [backend] },
}));

function completed(provider, truncated = false) {
  const outcome = parseJobOutcome({
    status: "done", exitCode: 0, stdout: `${digest}\n`, stderr: "", truncated: { stdout: truncated, stderr: false },
    receipt: {
      kind: "guest", job: randomUUID(), provider, backend,
      timings: { queuedMs: 0, bootMs: 1, execMs: 1, stopMs: 1 },
      transfers: provider.id === providers[0].capabilities.id ? [] : [
        { kind: "mount", at: "/work", protocol: "tls", links: [{ sender: "127.0.0.1", receiver: "127.0.0.1" }] },
      ],
      decided: { provider: "pinned", backend: "pinned" },
      placement: { onlineCpus: 1, cpuList: "0", memoryMiB: 128 },
    },
  });
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  return { index: 0, provider, outcome: outcome.value, refusals: [] };
}

function pool(schedule, cohort = providers) {
  return {
    registry: { async refresh() {}, list() { return cohort; } },
    async sampleHost(id) {
      return {
        identity: { id, platform: "test-os", architecture: "arm64", hardwareModel: "fixture", cores: 2 },
        loadAverage: [0, 0, 0],
      };
    },
    schedule,
  };
}

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), "fabric-benchmark-mount-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const run = (adapter, root) => runAcrossMountBenchmark(adapter, root, providers[0].capabilities.id, 1,
  "fixture mount benchmark", new AbortController().signal);

test("a failed mounted digest check cannot leave an output for the next arm", async t => {
  const root = await directory(t);
  let calls = 0;
  const record = await run(pool(async ([job]) => {
    await assert.rejects(readFile(join(root, "payload")), { code: "ENOENT" });
    await writeFile(join(root, "payload"), ++calls === 1 ? "partial output" : payload);
    const provider = providers.find(entry => entry.capabilities.id === job.where.id).capabilities;
    return [completed({ id: provider.id, name: provider.name })];
  }), root);
  assert.equal(calls, 2);
  assert.deepEqual(record.runs.map(run => run.status), ["failed", "passed"]);
  assert.match(record.runs[0].reason, /Host digest/);
  await assert.rejects(readFile(join(root, "payload")), { code: "ENOENT" });
});

test("mount measurements require the pinned provider in the scheduler result and receipt", async t => {
  const root = await directory(t);
  for (const misplaced of ["scheduler", "receipt"]) {
    const record = await run(pool(async ([job]) => {
      await writeFile(join(root, "payload"), payload);
      const actual = providers.find(entry => entry.capabilities.id !== job.where.id).capabilities;
      const requested = providers.find(entry => entry.capabilities.id === job.where.id).capabilities;
      const target = { id: requested.id, name: requested.name };
      const wrong = { id: actual.id, name: actual.name };
      const result = completed(misplaced === "receipt" ? wrong : target);
      return [{ ...result, provider: misplaced === "scheduler" ? wrong : target }];
    }), root);
    assert.ok(record.runs.every(run => run.status === "failed" && /provider/.test(run.reason)), misplaced);
    await assert.rejects(readFile(join(root, "payload")), { code: "ENOENT" });
  }
});

test("mount measurements reject ambiguous provider names before dispatch", async t => {
  const root = await directory(t);
  const duplicate = providers.map(provider => ({ ...provider, capabilities: { ...provider.capabilities, name: "same" } }));
  let calls = 0;
  await assert.rejects(run(pool(async () => { calls++; return []; }, duplicate), root), /unique.*names/);
  assert.equal(calls, 0);
});

test("mount measurements cannot pass with truncated stdout", async t => {
  const root = await directory(t);
  const record = await run(pool(async ([job]) => {
    await writeFile(join(root, "payload"), payload);
    const provider = providers.find(entry => entry.capabilities.id === job.where.id).capabilities;
    return [completed({ id: provider.id, name: provider.name }, true)];
  }), root);
  assert.ok(record.runs.every(run => run.status === "failed" && /stdout was truncated/.test(run.reason)));
  await assert.rejects(readFile(join(root, "payload")), { code: "ENOENT" });
});
