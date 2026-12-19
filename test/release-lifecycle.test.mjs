import "./private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  const version = options.contract ?? 1;
  const state = { registrations: 0, loads: 0, opens: 0, invokes: 0, closes: 0, contexts: [], instances: [] };
  const module = {
    descriptor: {
      id: capability, contract: version,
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
  if (options.stream) module.descriptor.verbs[0].stream = true;
  const sealed = await sealRelease(root, {
    publisher,
    capabilities: {
      [capability]: { expose: "./service", contract: version, ...(options.publishDescriptor && { descriptor: module.descriptor }) },
    },
    kernels: [createHash("sha256").update("fixture").digest("hex")],
  });
  const gate = fabricRemotes({
    cache: join(root, "cache"),
    pins: [{ publisher, artifactManifest: sealed.digest }],
    contracts: { [capability]: options.consumerContract ?? 1 },
  });
  gate.apply({
    registerRemotes() { state.registrations++; },
    async loadRemote() {
      state.loads++;
      return options.load ? options.load(module) : module;
    },
  });
  return { gate, directory: root, digest: sealed.digest, state };
}

test("adoption and dispatch open the one version the consumer names", async t => {
  const { gate, directory, state } = await fixture(t, { contract: 2, consumerContract: 2 });
  await gate.adopt(directory, { capability, contractVersion: 2 });
  const first = await gate.submit({ ...job, contractVersion: 2 });
  assert.equal(first.value.version, 2);
  const second = await gate.open({ capability });
  assert.equal(second.contractVersion, 2);
  assert.equal((await second.invoke("run", { id: "second" })).version, 2);
  await second.close();
  assert.equal(state.closes, 2);
});

test("an adoption's pending source read does not block opens or jobs on an adopted release", async t => {
  for (const outcome of ["success", "failure", "cancellation"]) {
    await t.test(outcome, async t => {
      const { gate, directory, digest, state } = await fixture(t);
      await gate.adopt(directory);
      const reading = Promise.withResolvers();
      const finishRead = Promise.withResolvers();
      const controller = new AbortController();
      const reason = new Error(`pending adoption ${outcome}`);
      const source = {
        digest,
        async read(path, _expectedBytes, signal) {
          if (path === "artifact-manifest.json") {
            reading.resolve();
            await finishRead.promise;
          }
          signal?.throwIfAborted();
          return readFile(join(directory, path));
        },
      };
      const adopting = gate.adopt(source, { signal: controller.signal }).then(
        release => ({ release, error: undefined }),
        error => ({ release: undefined, error }),
      );
      await reading.promise;
      let opened;
      const opening = gate.open({ capability, release: digest }).then(value => { opened = value; return value; });
      const submitted = gate.submit({ ...job, release: digest });
      // This runtime performs no I/O: the turn drains its load/open microtasks while
      // the adoption's only source read remains explicitly held by finishRead.
      await nextTurn();
      try {
        assert.ok(opened, "the verified release opened before the other adoption read finished");
        assert.equal((await opened.invoke("run", { id: "existing" })).id, "existing");
        assert.equal((await submitted).value.id, job.input.id);
        assert.equal(state.opens, 2);
        if (outcome === "failure") finishRead.reject(reason);
        else {
          if (outcome === "cancellation") controller.abort(reason);
          finishRead.resolve();
        }
        const result = await adopting;
        if (outcome === "success") assert.equal(result.release.digest, digest);
        else assert.equal(result.error, reason);
        assert.equal((await opened.invoke("run", { id: "still-open" })).id, "still-open");
      } finally {
        finishRead.resolve();
        await adopting;
        await (await opening).close();
        await submitted;
      }
      assert.equal(state.closes, 2);
    });
  }
});

test("concurrent cache preparation registers one release and publishes its waiter once", async t => {
  const { gate, directory, digest, state } = await fixture(t);
  const opening = gate.open({ capability, release: digest });
  const releases = await Promise.all([gate.adopt(directory), gate.adopt(directory)]);
  const opened = await opening;
  try {
    assert.deepEqual(releases.map(release => release.digest), [digest, digest]);
    assert.equal(state.registrations, 1);
    assert.equal(state.opens, 1);
    assert.equal((await opened.invoke("run", { id: "ready" })).id, "ready");
  } finally { await opened.close(); }
  assert.equal(state.closes, 1);
});

test("a version the release does not declare is refused before loading code", async t => {
  const { gate, directory, state } = await fixture(t, { contract: 2, consumerContract: 2 });
  await gate.adopt(directory);
  await assert.rejects(gate.submit({ ...job, contractVersion: 1 }), refused("unsupported-contract"));
  await assert.rejects(gate.open({ capability, contractVersion: 3 }), refused("unsupported-contract"));
  assert.equal(state.loads, 0);
  await assert.rejects(fixture(t, { contract: 2 }).then(other => other.gate.adopt(other.directory)), refused("unsupported-contract"));
});

test("a loaded descriptor that does not declare the named version is refused before open", async t => {
  const { gate, directory, state } = await fixture(t, {
    load(module) { module.descriptor.contract = 2; return module; },
  });
  await gate.adopt(directory);
  await assert.rejects(gate.open({ capability }), refused("unsupported-contract"));
  assert.equal(state.loads, 1);
  assert.equal(state.opens, 0);
});

test("a pinned service opens when the loaded descriptor matches even if schema keys are reordered", async t => {
  const { gate, directory, digest } = await fixture(t, {
    publishDescriptor: true,
    load(module) {
      module.descriptor.verbs[0].output.properties = { version: { type: "integer" }, id: { type: "string" } };
      return module;
    },
  });
  await gate.adopt(directory);
  const result = await gate.submit({ ...job, release: digest });
  assert.equal(result.release, digest);
  assert.deepEqual({ ...result.value }, { id: job.input.id, version: 1 });
});

test("a substituted loaded descriptor is refused before open", async t => {
  const { gate, directory, digest, state } = await fixture(t, {
    publishDescriptor: true,
    load(module) {
      module.descriptor.verbs[0].output.properties.version.type = "string";
      return module;
    },
  });
  await gate.adopt(directory);
  await assert.rejects(gate.open({ capability, release: digest }), refused("descriptor-mismatch"));
  assert.equal(state.opens, 0);
});

test("a pinned stream refuses one-shot and handle-based unary calls", async t => {
  const { gate, directory, digest, state } = await fixture(t, { stream: true, publishDescriptor: true });
  await gate.adopt(directory);
  await assert.rejects(gate.submit({ ...job, release: digest }), refused("invalid-input"));
  assert.equal(state.opens, 0);
  await using opened = await gate.open({ capability, release: digest });
  assert.equal(opened.descriptor.verbs[0].stream, true);
  await assert.rejects(opened.invoke(job.verb, job.input), refused("invalid-input"));
  assert.equal(state.invokes, 0);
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
  assert.equal(state.contexts[0].contractVersion, 1);
  assert.ok(state.contexts[0].signal instanceof AbortSignal);
  assert.equal(typeof state.contexts[0].readAsset, "function");
  assert.deepEqual({ ...await opened.invoke("run", { id: "a" }) }, { id: "a", version: 1 });
  assert.deepEqual({ ...await opened.invoke("run", { id: "b" }) }, { id: "b", version: 1 });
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
  assert.deepEqual({ ...await opened.invoke("run", { id: "next" }) }, { id: "next", version: 1 });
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
  running.resolve({ id: "pending", version: 1 });
  await close;
  assert.equal(state.closes, 1);
});

test("one-shot jobs close their capability and end its signal after success", async t => {
  const { gate, directory, digest, state } = await fixture(t);
  await gate.adopt(directory);
  const result = await gate.submit(job);
  assert.equal(result.release, digest);
  assert.deepEqual({ ...result.value }, { id: "first", version: 1 });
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
  running.resolve({ id: "first", version: 1 });
  assert.equal((await pending).value.id, "first");
});
