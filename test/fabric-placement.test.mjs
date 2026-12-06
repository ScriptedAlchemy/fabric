import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { runIndependent } from "@fabric/client/batch";
import { admissionCapacityRefusal, connect } from "@fabric/client/connect";

const singleHostOffer = { active: 0, freeCores: 1, limits: { concurrency: 1, oneHostCpus: 1, maxMemoryMiB: 512 } };
const capacityRefusal = () => Object.assign(new Error("No free cores at admission"), {
  name: "Busy", status: 429, [admissionCapacityRefusal]: "primary",
});

test("independent batch validates every job's supported options before discovering or submitting", async () => {
  const calls = [];
  const provider = { url: "https://host", async capabilities() { calls.push("capabilities"); return singleHostOffer; },
    async run() { calls.push("run"); } };
  for (const options of [{ hosts: 2 }, { unsupported: true }]) {
    await assert.rejects(runIndependent([provider], [{ command: "valid" }, { command: "invalid", options }]), TypeError);
  }
  assert.deepEqual(calls, []);
});

test("independent work stays on eligible single hosts and is never replayed after a disconnect", async () => {
  const calls = [];
  function provider(name, cores, active = 0) {
    return { url: "https://" + name, async capabilities() {
      return { active, limits: { concurrency: 1, oneHostCpus: cores, maxMemoryMiB: 512 } };
    }, async run(command) {
      calls.push([name, command]);
      if (command === "lost") throw Object.assign(new Error("lost"), { name: "ProviderDisconnected" });
      return name;
    } };
  }
  const jobs = [{ command: "wide", options: { cpus: 4 } }, { command: "lost" }, { command: "small" },
    { command: "oversized", options: { memoryMiB: 513 } }];
  const result = await runIndependent([provider("small", 1), provider("wide", 4), provider("busy", 8, 1)], jobs);
  assert.deepEqual(result.map(r => r.status), ["fulfilled", "rejected", "fulfilled", "rejected"]);
  assert.equal(result[0].value, "wide");
  assert.equal(calls.filter(c => c[1] === "lost").length, 1);
  assert.ok(calls.every(([host]) => host !== "busy"));
});

test("independent guests overlap within the remaining CPU and slot budgets", async () => {
  const first = Promise.withResolvers(), release = Promise.withResolvers();
  const waves = [];
  let cores = 0, guests = 0;
  const provider = {
    url: "https://host",
    async capabilities() { return { active: 1, freeCores: 3, limits: { concurrency: 3, oneHostCpus: 8, maxMemoryMiB: 512 } }; },
    async run(command, _args, options) {
      const count = options.cpus ?? 3;
      cores += count;
      guests++;
      waves.push([command, guests, cores]);
      if (command === "one") first.resolve();
      if (command === "two" || command === "one") await release.promise;
      cores -= count;
      guests--;
      return command;
    },
  };
  const jobs = [{ command: "two", options: { cpus: 2 } }, { command: "too-wide", options: { cpus: 4 } },
    { command: "all" }, { command: "one", options: { cpus: 1 } }];
  const result = runIndependent([provider], jobs);
  await first.promise;
  assert.deepEqual(waves, [["two", 1, 2], ["one", 2, 3]]);
  release.resolve();
  assert.deepEqual((await result).map(r => r.status), ["fulfilled", "rejected", "fulfilled", "fulfilled"]);
  assert.deepEqual(waves.at(-1), ["all", 1, 3]);
});

test("a healthy provider completes work while another provider is still being discovered", async () => {
  const slow = { url: "https://slow", capabilities: ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }) };
  const fast = { url: "https://fast", capabilities: async () => ({
    active: 0, freeCores: 2, limits: { concurrency: 2, oneHostCpus: 2, maxMemoryMiB: 512 },
  }), async run(command, _, { signal }) {
    assert.ok(!signal?.aborted);
    return command;
  } };
  assert.deepEqual(await runIndependent([slow, fast], [{ command: "true" }]), [{ status: "fulfilled", value: "true" }]);
});

test("a pre-acceptance capacity refusal leaves discovery open for another provider", async () => {
  const attempted = Promise.withResolvers(), discover = Promise.withResolvers();
  const calls = [];
  let discoverySignal;
  const busy = { url: "https://busy", capabilities: async () => singleHostOffer, async run(command) {
    calls.push(["busy", command]);
    attempted.resolve();
    throw capacityRefusal();
  } };
  const healthy = { url: "https://healthy", async capabilities({ signal }) {
    discoverySignal = signal;
    await discover.promise;
    signal.throwIfAborted();
    return singleHostOffer;
  }, async run(command) {
    calls.push(["healthy", command]);
    return command;
  } };
  const pending = runIndependent([busy, healthy], [{ command: "true" }]);
  await attempted.promise;
  assert.equal(discoverySignal.aborted, false);
  discover.resolve();
  assert.deepEqual(await pending, [{ status: "fulfilled", value: "true" }]);
  assert.deepEqual(calls, [["busy", "true"], ["healthy", "true"]]);
  assert.equal(discoverySignal.aborted, true);
});

test("an already discovered idle provider accepts requeued work and preserves result order", async () => {
  const attempted = Promise.withResolvers(), finishedFirst = Promise.withResolvers(), rejectAdmission = Promise.withResolvers();
  const calls = [];
  const busy = { url: "https://busy", capabilities: async () => singleHostOffer, async run(command) {
    calls.push(["busy", command]);
    attempted.resolve();
    await rejectAdmission.promise;
    throw capacityRefusal();
  } };
  const healthy = { url: "https://healthy", capabilities: async () => singleHostOffer, async run(command) {
    calls.push(["healthy", command]);
    if (command === "finished-first") finishedFirst.resolve();
    return command;
  } };
  const pending = runIndependent([busy, healthy], [{ command: "retried" }, { command: "finished-first" }]);
  await attempted.promise;
  // The second command completes while the first provider has not answered admission.
  await finishedFirst.promise;
  await setImmediate();
  rejectAdmission.resolve();
  assert.deepEqual(await pending, [{ status: "fulfilled", value: "retried" }, { status: "fulfilled", value: "finished-first" }]);
  assert.deepEqual(calls, [["busy", "retried"], ["healthy", "finished-first"], ["healthy", "retried"]]);
});

test("capacity retries are bounded by the discovered providers", async () => {
  const calls = [], refusals = [];
  const providers = ["one", "two", "three"].map(name => ({ url: `https://${name}`,
    capabilities: async () => singleHostOffer, async run() {
      calls.push(name);
      const error = capacityRefusal();
      refusals.push(error);
      throw error;
    } }));
  const [result] = await runIndependent(providers, [{ command: "true" }]);
  assert.deepEqual(calls, ["one", "two", "three"]);
  assert.equal(result.status, "rejected");
  assert.equal(result.reason, refusals.at(-1));
});

test("a synchronous capacity refusal can use another already discovered provider", async () => {
  const calls = [];
  const providers = ["busy", "healthy"].map(name => ({ url: `https://${name}`,
    capabilities: async () => singleHostOffer, run(command) {
      calls.push(name);
      if (name === "busy") throw capacityRefusal();
      return command;
    } }));
  assert.deepEqual(await runIndependent(providers, [{ command: "true" }]), [{ status: "fulfilled", value: "true" }]);
  assert.deepEqual(calls, ["busy", "healthy"]);
});

test("unmarked failures are never replayed on another provider", async () => {
  for (const error of [Object.assign(new Error("busy after acceptance"), { name: "Busy", status: 429 }),
    Object.assign(new Error("unknown submission outcome"), { name: "ProviderUnreachable" }),
    Object.assign(new Error("lost accepted execution"), { name: "ProviderDisconnected" })]) {
    const calls = [];
    const providers = ["first", "second"].map(name => ({ url: `https://${name}`,
      capabilities: async () => singleHostOffer, async run() { calls.push(name); throw error; } }));
    const [result] = await runIndependent(providers, [{ command: "true" }]);
    assert.deepEqual(calls, ["first"]);
    assert.equal(result.reason, error);
  }
});

test("a shared job signal cancels running and queued jobs without cancelling other work", async () => {
  const global = new AbortController(), shared = new AbortController(), started = Promise.withResolvers();
  const reason = new Error("cancel these jobs"), calls = [];
  const provider = { url: "https://host", capabilities: async () => singleHostOffer, async run(command, _, { signal }) {
    calls.push(command);
    if (command === "unaffected") return command;
    started.resolve();
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } };
  const pending = runIndependent([provider], [
    { command: "running", options: { signal: shared.signal } },
    { command: "queued", options: { signal: shared.signal } }, { command: "unaffected" },
  ], { signal: global.signal });
  await started.promise;
  shared.abort(reason);
  const results = await pending;
  assert.deepEqual(results, [{ status: "rejected", reason }, { status: "rejected", reason }, { status: "fulfilled", value: "unaffected" }]);
  assert.deepEqual(calls, ["running", "unaffected"]);
  assert.equal(global.signal.aborted, false);
  assert.equal(getEventListeners(global.signal, "abort").length, 0);
  assert.equal(getEventListeners(shared.signal, "abort").length, 0);
});

test("global cancellation aborts running jobs and discovery without waiting for an uncooperative probe", async () => {
  const global = new AbortController(), individual = new AbortController(), started = Promise.withResolvers();
  const reason = new Error("cancel batch");
  let discoverySignal, jobSignal;
  const slow = { url: "https://slow", capabilities({ signal }) {
    discoverySignal = signal;
    return new Promise(() => {});
  } };
  const active = { url: "https://active", capabilities: async () => singleHostOffer, async run(_command, _args, { signal }) {
    jobSignal = signal;
    started.resolve();
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } };
  const pending = runIndependent([slow, active], [{ command: "running", options: { signal: individual.signal } }], { signal: global.signal });
  await started.promise;
  global.abort(reason);
  await assert.rejects(pending, error => error === reason);
  assert.equal(jobSignal.reason, reason);
  assert.equal(discoverySignal.aborted, true);
  assert.equal(individual.signal.aborted, false);
  assert.equal(getEventListeners(global.signal, "abort").length, 0);
  assert.equal(getEventListeners(individual.signal, "abort").length, 0);
});

test("independent work respects available memory including default guest sizes", async () => {
  const full = Promise.withResolvers(), release = Promise.withResolvers();
  const waves = [];
  let memory = 0;
  const provider = { url: "https://host", capabilities: async () => ({ active: 0, freeCores: 3, freeMemoryMiB: 768,
    limits: { concurrency: 3, oneHostCpus: 3, maxMemoryMiB: 512 } }), async run(command, _, options) {
    const size = options.memoryMiB ?? 512;
    memory += size;
    waves.push([command, memory]);
    if (memory === 768) full.resolve();
    if (command !== "default") await release.promise;
    memory -= size;
    return command;
  } };
  const pending = runIndependent([provider], [{ command: "large", options: { cpus: 1, memoryMiB: 512 } },
    { command: "default", options: { cpus: 1 } }, { command: "small", options: { cpus: 1, memoryMiB: 256 } }]);
  await full.promise;
  assert.deepEqual(waves, [["large", 512], ["small", 768]]);
  release.resolve();
  assert.deepEqual((await pending).map(result => result.value), ["large", "default", "small"]);
  assert.deepEqual(waves.at(-1), ["default", 512]);
});

test("malformed memory capacity is ignored while omitted legacy capacity stays usable", async () => {
  for (const freeMemoryMiB of [null, -1, "512", 512.5, NaN, Infinity]) {
    const calls = [];
    const malformed = { url: "https://malformed", capabilities: async () => ({ ...singleHostOffer, freeMemoryMiB }),
      async run() { calls.push("malformed"); return "malformed"; } };
    const legacy = { url: "https://legacy", capabilities: async () => singleHostOffer,
      async run(command) { calls.push("legacy"); return command; } };
    assert.deepEqual(await runIndependent([malformed, legacy], [{ command: "true" }]), [{ status: "fulfilled", value: "true" }]);
    assert.deepEqual(calls, ["legacy"]);
  }
});

test("provider client sends one job and rejects unsupported options before submitting", async () => {
  const requests = [];
  const api = connect("https://compute", { token: "provider-token", fetch: async (url, init) => {
    requests.push({ path: url.pathname, method: init.method, redirect: init.redirect, body: JSON.parse(init.body) });
    return new Response('{"type":"accepted","id":"job"}\n{"type":"result","result":{"exitCode":0}}\n');
  } });
  await assert.rejects(api.run("true", [], { reserve: [] }), TypeError);
  assert.deepEqual(requests, []);
  assert.equal((await api.run("true", [], { cpus: 2 })).provider.id, "job");
  assert.deepEqual(requests, [{ path: "/v1/runs", method: "POST", redirect: "error",
    body: { command: "true", args: [], cpus: 2 } }]);
});

