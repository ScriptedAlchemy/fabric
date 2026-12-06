import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { bootRemote, createRemoteLoader } from "../packages/client/src/remote.ts";

test("a cancellation during remote loading prevents a late module from booting a guest", async () => {
  const loaded = Promise.withResolvers();
  const controller = new AbortController();
  let boots = 0;
  const running = bootRemote({ load: () => loaded.promise }, { signal: controller.signal });
  const reason = new Error("boot cancelled");
  controller.abort(reason);
  loaded.resolve({ boot() { boots++; } });
  await assert.rejects(running, error => error === reason);
  assert.equal(boots, 0);
});

test("remote handles retain their manifest across interleaved loads and recover after a failed load", async () => {
  const id = randomUUID();
  const attempts = [];
  const createRemote = createRemoteLoader("loader_" + id, {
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
  });
  const a = createRemote(`https://remote.test/a/${id}/mf-manifest.json`);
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
