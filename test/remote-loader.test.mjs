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
  assert.deepEqual(attempts, [["a", "./example"], ["b", "./example"], ["a", "./example"],
    ["b", "./missing"], ["a", "./example"]]);
});
