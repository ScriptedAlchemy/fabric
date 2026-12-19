import "./private-home.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { artifactPlugin } from "../packages/client/src/artifact-plugin.ts";
import { bootRemote, createRemoteLoader } from "../packages/client/src/remote.ts";

test("a cancellation during remote loading prevents a late module from booting a guest", async () => {
  const loaded = Promise.withResolvers();
  const controller = new AbortController();
  let boots = 0;
  const running = bootRemote({ load: () => loaded.promise }, { signal: controller.signal });
  const reason = new Error("boot cancelled");
  let settled = false;
  running.then(() => { settled = true; }, () => { settled = true; });
  const rejected = assert.rejects(running, error => error === reason);
  controller.abort(reason);
  await new Promise(setImmediate);
  const rejectedBeforeLoadFinished = settled;
  loaded.resolve({ boot() { boots++; } });
  await rejected;
  assert.equal(rejectedBeforeLoadFinished, true, "cancellation must not wait for the remote to load");
  assert.equal(boots, 0);
});

test("a cancelled boot rejects promptly and stops a guest that finishes booting later", async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const controller = new AbortController(), reason = new Error("boot cancelled");
  let stops = 0, settled = false;
  const vm = { async stop() { stops++; } };
  const running = bootRemote({ async load() { return { boot() { started.resolve(); return release.promise; } }; } },
    { signal: controller.signal });
  const outcome = running.then(value => { settled = true; return { value }; }, error => { settled = true; return { error }; });
  await started.promise;
  controller.abort(reason);
  await new Promise(setImmediate);
  const rejectedBeforeBootFinished = settled;
  release.resolve(vm);
  const result = await outcome;
  await new Promise(setImmediate);
  assert.equal(rejectedBeforeBootFinished, true, "cancellation must not wait for the guest to boot");
  assert.equal(result.error, reason);
  assert.equal(stops, 1);
});

test("a completed remote boot no longer responds to its boot signal", async () => {
  const controller = new AbortController();
  let stops = 0;
  const vm = { async stop() { stops++; } };
  assert.equal(await bootRemote({ async load() { return { async boot() { return vm; } }; } },
    { signal: controller.signal }), vm);
  controller.abort();
  await new Promise(setImmediate);
  assert.equal(stops, 0);
});

test("cancellation at boot completion either returns or stops the guest", async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const controller = new AbortController(), reason = new Error("cancelled at boot handoff");
  let stops = 0;
  const vm = { async stop() { stops++; } };
  const running = bootRemote({ async load() { return { boot() { started.resolve(); return release.promise; } }; } },
    { signal: controller.signal });
  const outcome = running.then(value => ({ value }), error => ({ error }));
  await started.promise;
  release.resolve(vm);
  queueMicrotask(() => controller.abort(reason));
  const result = await outcome;
  await new Promise(setImmediate);
  if (result.error) {
    assert.equal(result.error, reason);
    assert.equal(stops, 1, "a guest hidden by a rejected boot must be stopped");
  } else {
    assert.equal(result.value, vm);
    assert.equal(stops, 0, "a completed boot no longer responds to its boot signal");
  }
});

test("remote handles retain their manifest across interleaved loads and recover after a failed load", async () => {
  const id = randomUUID();
  const attempts = [];
  const createRemote = createRemoteLoader("loader_" + id, artifactPlugin({
    read: async url => {
      const name = url.pathname.split("/")[1];
      return Response.json({ metaData: { globalName: name + id, buildInfo: { buildVersion: "1" },
        remoteEntry: { path: "", name: "remoteEntry.js", type: "script" }, publicPath: "auto" },
        shared: [], remotes: [], exposes: [{ name: "example", path: "./example",
          assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } } }] });
    },
    loadEntry({ remoteInfo }) {
      const name = new URL(remoteInfo.entry).pathname.split("/")[1];
      return { init() {}, async get(expose) {
        attempts.push([name, expose]);
        if (expose !== "./example") throw new Error("missing expose");
        return () => ({ name });
      } };
    },
  }));
  const source = new URL(`https://remote.test/a/${id}/mf-manifest.json`);
  const a = createRemote(source);
  source.pathname = `/changed/${id}/mf-manifest.json`;
  const b = createRemote(`https://remote.test/b/${id}/mf-manifest.json`);
  assert.deepEqual(await Promise.all([a.load("example"), b.load("example"), a.load("example")]),
    [{ name: "a" }, { name: "b" }, { name: "a" }]);
  const failed = assert.rejects(b.load("missing"), /missing expose/);
  const recovered = a.load("example");
  await failed;
  assert.deepEqual(await recovered, { name: "a" });
  assert.deepEqual(attempts, [["a", "./example"], ["b", "./example"], ["b", "./missing"], ["a", "./example"]]);
});

test("an unrelated manifest loads while another expose waits, and a cancelled coalesced caller stays independent", async t => {
  const id = randomUUID(), entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const reads = [], gets = [];
  const createRemote = createRemoteLoader("parallel_" + id, artifactPlugin({
    async read(url) {
      reads.push(url.href);
      return Response.json({ metaData: { globalName: "same_container_" + id, buildInfo: { buildVersion: "1" },
        remoteEntry: { path: "", name: "remoteEntry.js", type: "commonjs-module" }, publicPath: "auto" },
        shared: [], remotes: [], exposes: [{ name: "example", path: "./example",
          assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } } }] });
    },
    loadEntry({ remoteInfo }) {
      const name = new URL(remoteInfo.entry).pathname.split("/")[1];
      return { init() {}, async get() {
        gets.push(name);
        if (name === "held") { entered.resolve(); await release.promise; }
        return () => ({ name });
      } };
    },
  }));
  const source = `https://remote.test/held/${id}/mf-manifest.json`;
  const controller = new AbortController(), reason = new Error("cancel one caller");
  const cancelled = createRemote(source, controller.signal).load("example");
  const retained = createRemote(new URL(source)).load("example");
  let cancelledOutcome;
  const cancelledResult = cancelled.then(value => { cancelledOutcome = { value }; }, error => { cancelledOutcome = { error }; });
  await entered.promise;
  let fast;
  const other = createRemote(`https://remote.test/fast/${id}/mf-manifest.json`).load("example").then(value => { fast = value; });
  // The fast fixture performs only in-process promise work; let its microtasks finish while held remains blocked.
  await new Promise(setImmediate);
  assert.deepEqual(fast, { name: "fast" });
  assert.deepEqual(gets, ["held", "fast"], "coalesced callers share one expose load");
  controller.abort(reason);
  await new Promise(setImmediate);
  assert.deepEqual(cancelledOutcome, { error: reason });
  await cancelledResult;
  release.resolve();
  assert.deepEqual(await retained, { name: "held" });
  await other;
  assert.equal(reads.filter(url => url === source).length, 1);
});

test("a failed manifest or entry can retry without blocking a different source", async () => {
  for (const stage of ["manifest", "entry"]) {
    const id = randomUUID();
    let attempts = 0;
    const createRemote = createRemoteLoader("retry_" + id, artifactPlugin({
      async read(url) {
        if (url.pathname.startsWith("/retry/") && stage === "manifest" && attempts++ === 0) return new Response("unavailable", { status: 503 });
        return Response.json({ metaData: { globalName: "container_" + id, buildInfo: { buildVersion: "1" },
          remoteEntry: { path: "", name: "remoteEntry.js", type: "commonjs-module" }, publicPath: "auto" },
          shared: [], remotes: [], exposes: [{ name: "example", path: "./example",
            assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } } }] });
      },
      loadEntry({ remoteInfo }) {
        const name = new URL(remoteInfo.entry).pathname.split("/")[1];
        if (name === "retry" && stage === "entry" && attempts++ === 0) throw new Error("entry unavailable");
        return { init() {}, async get() { return () => ({ name }); } };
      },
    }));
    const failed = createRemote(`https://remote.test/retry/${id}/mf-manifest.json`);
    await assert.rejects(failed.load("example"));
    assert.deepEqual(await createRemote(`https://remote.test/other/${id}/mf-manifest.json`).load("example"), { name: "other" });
    assert.deepEqual(await failed.load("example"), { name: "retry" });
  }
});

test("classic script entries sharing a global wait only for that global and cached notifications cannot release its turn", async t => {
  const id = randomUUID(), entered = Promise.withResolvers(), release = Promise.withResolvers(), entries = [];
  const shared = "script_shared_" + id, separate = "script_separate_" + id;
  t.after(() => { release.resolve(); delete globalThis[shared]; delete globalThis[separate]; });
  const createRemote = createRemoteLoader("scripts_" + id, artifactPlugin({
    async read(url) {
      return Response.json({ metaData: { globalName: url.pathname.startsWith("/other/") ? separate : shared,
        buildInfo: { buildVersion: "1" }, remoteEntry: { path: "", name: "remoteEntry.js", type: "script" }, publicPath: "auto" },
        shared: [], remotes: [], exposes: [{ name: "example", path: "./example",
          assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } } }] });
    },
    async loadEntry({ remoteInfo }) {
      const name = new URL(remoteInfo.entry).pathname.split("/")[1];
      entries.push(name);
      if (name === "held") { entered.resolve(); await release.promise; }
      const container = { init() {}, async get() { return () => ({ name }); } };
      globalThis[remoteInfo.entryGlobalName] = container;
      return container;
    },
  }));
  const remote = name => createRemote(`https://remote.test/${name}/${id}/mf-manifest.json`);
  const first = remote("first");
  assert.deepEqual(await first.load("example"), { name: "first" });
  const held = remote("held").load("example");
  await entered.promise;
  assert.deepEqual(await first.load("example"), { name: "first" });
  const queued = remote("queued").load("example");
  assert.deepEqual(await remote("other").load("example"), { name: "other" });
  assert.deepEqual(entries, ["first", "held", "other"]);
  release.resolve();
  assert.deepEqual(await held, { name: "held" });
  assert.deepEqual(await queued, { name: "queued" });
});

test("a remote loader works when secure-context randomUUID is unavailable", async t => {
  const id = randomUUID();
  t.mock.method(globalThis.crypto, "randomUUID", () => { throw new Error("randomUUID requires a secure context"); });
  const createRemote = createRemoteLoader("http_page_" + id, artifactPlugin({
    async read() {
      return Response.json({ metaData: { globalName: "http_container_" + id, buildInfo: { buildVersion: "1" },
        remoteEntry: { path: "", name: "remoteEntry.js", type: "module" }, publicPath: "auto" },
        shared: [], remotes: [], exposes: [{ name: "example", path: "./example",
          assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } } }] });
    },
    loadEntry() { return { init() {}, async get() { return () => ({ loaded: true }); } }; },
  }));
  assert.deepEqual(await createRemote(`http://remote.test/${id}/mf-manifest.json`).load("example"), { loaded: true });
});
