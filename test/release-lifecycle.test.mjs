import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import { fabricRemotes } from "@fabric/client/release/remotes";
import { RELEASE_NAME_PLACEHOLDER } from "@fabric/client/release/bytes";
import { ReleaseRefused } from "@fabric/client/release/refusal";
import { sealRelease } from "@fabric/client/release/seal";

const capability = "acme.service";
const publisher = `SHA256:${"a".repeat(64)}`;
const job = { capability, verb: "run", input: { id: "first" } };
const refused = kind => error => error instanceof ReleaseRefused && error.kind === kind;

// Use a sealed release and an injected runtime to exercise gate lifetimes without a guest kernel.
// release-gate.test.mjs separately exercises actual bundled containers and their verified chunks.
async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "fabric-release-life-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = RELEASE_NAME_PLACEHOLDER;
  await writeFile(join(root, "remoteEntry.js"), `module.exports = { name: ${JSON.stringify(name)} };`);
  await writeFile(join(root, "mf-manifest.json"), JSON.stringify({
    id: name, name,
    metaData: { name, globalName: name },
    shared: [],
    exposes: [{ path: "./service", assets: { js: { sync: ["remoteEntry.js"], async: [] } } }],
  }));
  const versions = options.contracts ?? [1, 2, 3];
  const sealed = await sealRelease(root, {
    publisher,
    capabilities: { [capability]: { expose: "./service", contracts: versions } },
    kernels: [createHash("sha256").update("fixture").digest("hex")],
  });
  const state = { loads: 0, opens: 0, invokes: 0, closes: 0, contexts: [], instances: [] };
  const module = {
    descriptor: {
      id: capability, contracts: versions,
      verbs: [{ name: "run", description: "One request.",
        input: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        output: { type: "object", required: ["id", "version"], properties: { id: { type: "string" }, version: { type: "integer" } } },
      }],
    },
    async open(context) {
      assert.equal(this, module, "open must retain its module receiver");
      state.opens++;
      state.contexts.push(context);
      const instance = {
        async invoke(_verb, input) {
          assert.equal(this, instance, "invoke must retain its capability receiver");
          state.invokes++;
          return { id: input.id, version: context.contractVersion };
        },
        async close() {
          assert.equal(this, instance, "close must retain its capability receiver");
          state.closes++;
        },
      };
      state.instances.push(instance);
      return options.open ? options.open(context, instance, state) : instance;
    },
  };
  const gate = fabricRemotes({
    cache: join(root, "cache"),
    pins: [{ publisher, artifactManifest: sealed.digest }],
    contracts: { [capability]: options.consumerContracts ?? versions },
  });
  gate.apply({
    registerRemotes() {},
    async loadRemote() {
      state.loads++;
      return options.load ? options.load(module) : module;
    },
  });
  return { gate, directory: root, digest: sealed.digest, state };
}

test("adoption and dispatch negotiate the highest version common to every participant", async t => {
  const { gate, directory, state } = await fixture(t, { contracts: [3, 1, 2], consumerContracts: [1, 3, 2] });
  await gate.adopt(directory, { capability, providerContracts: [1] });
  const first = await gate.submit({ ...job, providerContracts: [1] });
  assert.equal(first.value.version, 1);
  const second = await gate.open({ capability, providerContracts: [1, 2] });
  assert.equal(second.contractVersion, 2);
  assert.equal((await second.invoke("run", { id: "second" })).version, 2);
  await second.close();
  assert.equal(state.closes, 2);
});

test("pairwise compatibility without a three-way common version is refused before loading code", async t => {
  const { gate, directory, state } = await fixture(t, { contracts: [2, 3], consumerContracts: [1, 2] });
  await gate.adopt(directory);
  await assert.rejects(gate.submit({ ...job, providerContracts: [1, 3] }), refused("unsupported-contract"));
  assert.equal(state.loads, 0);
});

test("the loaded descriptor participates in the final common contract version", async t => {
  const { gate, directory, state } = await fixture(t, {
    contracts: [1, 2],
    load(module) { module.descriptor.contracts = [1]; return module; },
  });
  await gate.adopt(directory);
  const opened = await gate.open({ capability, providerContracts: [1, 2] });
  assert.equal(opened.contractVersion, 1);
  assert.equal((await opened.invoke("run", { id: "lower" })).version, 1);
  assert.equal(state.contexts[0].contractVersion, 1);
  await opened.close();
});

test("a pinned waiter rejects when its adopted release lacks the requested capability", async t => {
  const { gate, directory, digest, state } = await fixture(t);
  const pending = assert.rejects(gate.submit({ ...job, capability: "acme.missing", release: digest }), refused("unknown-capability"));
  await gate.adopt(directory);
  await pending;
  assert.equal(state.loads, 0);
});

test("a cancelled queued request is removed before a later adoption", async t => {
  const { gate, directory, state } = await fixture(t);
  const controller = new AbortController();
  const reason = new Error("cancel queued request");
  const pending = assert.rejects(gate.submit(job, { signal: controller.signal }), error => error === reason);
  await nextTurn();
  controller.abort(reason);
  await pending;
  await gate.adopt(directory);
  await nextTurn();
  assert.equal(state.loads, 0);
});

test("cancellation while a remote loads never opens its late module", async t => {
  const entered = Promise.withResolvers();
  const loading = Promise.withResolvers();
  const { gate, directory, state } = await fixture(t, { load(module) { entered.resolve(); return loading.promise.then(() => module); } });
  await gate.adopt(directory);
  const controller = new AbortController();
  const reason = new Error("cancel loading");
  const pending = assert.rejects(gate.submit(job, { signal: controller.signal }), error => error === reason);
  await entered.promise;
  controller.abort(reason);
  await pending;
  loading.resolve();
  await nextTurn();
  assert.equal(state.opens, 0);
});

test("cancellation during open disposes a late capability exactly once", async t => {
  const entered = Promise.withResolvers();
  const opening = Promise.withResolvers();
  const { gate, directory, state } = await fixture(t, { open(_context, instance) { entered.resolve(); return opening.promise.then(() => instance); } });
  await gate.adopt(directory);
  const controller = new AbortController();
  const reason = new Error("cancel opening");
  const pending = assert.rejects(gate.open({ capability }, { signal: controller.signal }), error => error === reason);
  await entered.promise;
  controller.abort(reason);
  await pending;
  assert.equal(state.contexts[0].signal.aborted, true);
  opening.resolve();
  await nextTurn();
  assert.equal(state.closes, 1);
  assert.equal(state.invokes, 0);
});

test("an owning loader can wait for aborted open cleanup before releasing its dependencies", async t => {
  const entered = Promise.withResolvers();
  const opening = Promise.withResolvers();
  const cleanupStarted = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  const { gate, directory, state } = await fixture(t, { open(_context, instance) {
    instance.close = async () => { state.closes++; cleanupStarted.resolve(); await cleanup.promise; };
    entered.resolve();
    return opening.promise.then(() => instance);
  } });
  await gate.adopt(directory);
  const controller = new AbortController();
  const reason = new Error("cancel owned open");
  let settled = false;
  const pending = assert.rejects(gate.open({ capability }, { signal: controller.signal, waitForCleanup: true }), error => error === reason)
    .then(() => { settled = true; });
  await entered.promise;
  controller.abort(reason);
  await nextTurn();
  assert.equal(settled, false);
  opening.resolve();
  await cleanupStarted.promise;
  assert.equal(settled, false);
  cleanup.resolve();
  await pending;
  assert.equal(state.closes, 1);
});

test("persistent capabilities retain their instance and local dependencies until idempotent close", async t => {
  const { gate, directory, digest, state } = await fixture(t);
  await gate.adopt(directory);
  const dependency = { value: 7 };
  const resources = { cpus: 2, memoryMiB: 256 };
  const dependencies = { state: dependency };
  const opened = await gate.open({ capability }, { context: {
    resources, dependencies, contractVersion: 1000, signal: "untrusted", readAsset: "untrusted",
  } });
  assert.equal(opened.release, digest);
  assert.equal(opened.instance, state.instances[0]);
  assert.equal(state.contexts[0].dependencies, dependencies);
  assert.equal(state.contexts[0].resources, resources);
  assert.equal(state.contexts[0].contractVersion, 3);
  assert.ok(state.contexts[0].signal instanceof AbortSignal);
  assert.equal(typeof state.contexts[0].readAsset, "function");
  assert.deepEqual({ ...await opened.invoke("run", { id: "a" }) }, { id: "a", version: 3 });
  assert.deepEqual({ ...await opened.invoke("run", { id: "b" }) }, { id: "b", version: 3 });
  assert.equal(state.opens, 1);
  assert.equal(state.contexts[0].signal.aborted, false);
  const closing = opened.close();
  assert.equal(opened.close(), closing);
  await closing;
  assert.equal(state.contexts[0].signal.aborted, true);
  assert.equal(state.closes, 1);
  await assert.rejects(opened.invoke("run", { id: "closed" }), { name: "AbortError" });
});

test("per-call cancellation leaves the persistent capability available for another request", async t => {
  const entered = Promise.withResolvers();
  const { gate, directory, state } = await fixture(t, { open(_context, instance) {
    const invoke = instance.invoke;
    instance.invoke = async function (verb, input, { signal }) {
      if (input.id !== "cancel") return invoke.call(this, verb, input);
      entered.resolve(signal);
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    return instance;
  } });
  await gate.adopt(directory);
  const opened = await gate.open({ capability });
  const controller = new AbortController();
  const reason = new Error("cancel one call");
  const pending = assert.rejects(opened.invoke("run", { id: "cancel" }, { signal: controller.signal }), error => error === reason);
  const callSignal = await entered.promise;
  controller.abort(reason);
  await pending;
  assert.equal(callSignal.reason, reason);
  assert.equal(state.contexts[0].signal.aborted, false);
  assert.deepEqual({ ...await opened.invoke("run", { id: "next" }) }, { id: "next", version: 3 });
  await opened.close();
  assert.equal(state.closes, 1);
});

test("close waits for an underlying call to settle before disposing its resources", async t => {
  const entered = Promise.withResolvers();
  const running = Promise.withResolvers();
  const { gate, directory, state } = await fixture(t, { open(_context, instance) {
    instance.invoke = () => { entered.resolve(); return running.promise; };
    return instance;
  } });
  await gate.adopt(directory);
  const opened = await gate.open({ capability });
  const invocation = assert.rejects(opened.invoke("run", { id: "pending" }), { name: "AbortError" });
  await entered.promise;
  let closed = false;
  const close = opened.close().then(() => { closed = true; });
  await invocation;
  assert.equal(closed, false);
  assert.equal(state.closes, 0);
  running.resolve({ id: "pending", version: 3 });
  await close;
  assert.equal(state.closes, 1);
});

test("one-shot jobs close their capability and end its signal after success", async t => {
  const { gate, directory, digest, state } = await fixture(t);
  await gate.adopt(directory);
  const result = await gate.submit(job);
  assert.equal(result.release, digest);
  assert.deepEqual({ ...result.value }, { id: "first", version: 3 });
  assert.equal(state.contexts[0].signal.aborted, true);
  assert.equal(state.closes, 1);
});

test("invalid one-shot input is refused before open can allocate resources", async t => {
  const { gate, directory, state } = await fixture(t);
  await gate.adopt(directory);
  await assert.rejects(gate.submit({ ...job, input: { id: 42 } }), refused("invalid-input"));
  assert.equal(state.opens, 0);
});

test("output validation failures close the capability without hiding the original error", async t => {
  const { gate, directory, state } = await fixture(t, { open(_context, instance) {
    instance.invoke = () => ({ id: 42 });
    instance.close = () => { state.closes++; throw new Error("cleanup failed"); };
    return instance;
  } });
  await gate.adopt(directory);
  await assert.rejects(gate.submit(job), refused("descriptor-mismatch"));
  assert.equal(state.closes, 1);
  assert.equal(state.contexts[0].signal.aborted, true);
});

test("async disposal is preferred and parent cancellation closes a persistent handle once", async t => {
  let disposed = 0;
  const { gate, directory, state } = await fixture(t, { open(_context, instance) {
    instance[Symbol.asyncDispose] = async function () { assert.equal(this, instance); disposed++; };
    return instance;
  } });
  await gate.adopt(directory);
  const controller = new AbortController();
  const opened = await gate.open({ capability }, { signal: controller.signal });
  controller.abort(new Error("application stopped"));
  await opened.close();
  await opened[Symbol.asyncDispose]();
  assert.equal(disposed, 1);
  assert.equal(state.closes, 0);
});

test("adopting a release does not wait for a queued job's execution", async t => {
  const entered = Promise.withResolvers();
  const running = Promise.withResolvers();
  const { gate, directory } = await fixture(t, { open(_context, instance) {
    instance.invoke = () => { entered.resolve(); return running.promise; };
    return instance;
  } });
  const pending = gate.submit(job);
  await gate.adopt(directory);
  await entered.promise;
  running.resolve({ id: "first", version: 3 });
  assert.equal((await pending).value.id, "first");
});
