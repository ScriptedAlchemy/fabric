import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "@rstest/core";
import { skipReason } from "../capability-test.ts";
import { kernelMissing, remoteBuild } from "./build.ts";
import { pathToFileURL } from "node:url";
import { bootNodeMachine, loadNodeRemote } from "../../../packages/client/src/node.ts";

async function fixture(t, machine, loading, { globalName, type = "commonjs-module" } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "node-remote-lifecycle-"));
  const key = "nodeRemote_" + randomUUID().replaceAll("-", "");
  const state = { machine, loading, loads: 0 };
  globalThis[key] = state;
  t.onTestFinished(async () => { delete globalThis[key]; await rm(directory, { recursive: true, force: true }); });
  await writeFile(join(directory, "remoteEntry.cjs"), `module.exports = {
    init() {},
    async get(name) {
      if (name !== "./machine") throw new Error("Unexpected expose " + name);
      const fixture = globalThis[${JSON.stringify(key)}];
      fixture.loads++;
      if (fixture.loading) {
        fixture.loading.started.resolve();
        await fixture.loading.release.promise;
      }
      return () => fixture.machine;
    },
  };`);
  await writeFile(join(directory, "mf-manifest.json"), JSON.stringify({
    metaData: { globalName: globalName ?? key + "_container", buildInfo: { buildVersion: "1" },
      remoteEntry: { path: "", name: "remoteEntry.cjs", type }, publicPath: "auto" },
    remotes: [], shared: [], exposes: [{ name: "machine", path: "./machine",
      assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } } }],
  }));
  return { directory, entry: pathToFileURL(join(directory, "mf-manifest.json")), state };
}

async function overHttp(t, fixtures) {
  const requests = [];
  const server = createServer(async (request, response) => {
    requests.push(request.url);
    const [, label, file] = request.url.split("/");
    const fixture = fixtures[label];
    if (!fixture || !["mf-manifest.json", "remoteEntry.cjs"].includes(file)) { response.writeHead(404).end(); return; }
    try {
      response.setHeader("Content-Type", file.endsWith(".json") ? "application/json" : "text/javascript");
      response.end(await readFile(join(fixture.directory, file)));
    } catch (error) { response.writeHead(500).end(String(error)); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.onTestFinished(() => new Promise(resolve => server.close(resolve)));
  return { requests, entry: label => `http://127.0.0.1:${server.address().port}/${label}/mf-manifest.json` };
}

test("an already cancelled Node boot rejects before resolving its remote", async () => {
  const reason = new Error("cancelled before boot");
  await assert.rejects(bootNodeMachine("not a manifest URL", { signal: AbortSignal.abort(reason) }), error => error === reason);
});

test("a Node boot can cancel while another caller shares its unfinished remote load", async t => {
  const loading = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  const firstFixture = await fixture(t, { async boot() { return "first guest"; } }, loading);
  const first = bootNodeMachine(firstFixture.entry);
  await loading.started.promise;
  const controller = new AbortController(), reason = new Error("cancelled while loading");
  const second = bootNodeMachine(firstFixture.entry, { signal: controller.signal });
  let settled = false;
  second.then(() => { settled = true; }, () => { settled = true; });
  const rejected = assert.rejects(second, error => error === reason);
  controller.abort(reason);
  await new Promise(setImmediate);
  const rejectedBeforeActiveLoadFinished = settled;
  loading.release.resolve();
  assert.equal(await first, "first guest");
  await rejected;
  assert.equal(rejectedBeforeActiveLoadFinished, true, "cancellation must not wait for the shared load");
  assert.equal(firstFixture.state.loads, 1, "coalesced callers load the expose once");
});

test("HTTP CommonJS manifests with the same published global keep distinct containers", async t => {
  const globalName = "same_remote_" + randomUUID().replaceAll("-", "");
  const a = await fixture(t, { label: "a" }, undefined, { globalName });
  const b = await fixture(t, { label: "b" }, undefined, { globalName });
  const http = await overHttp(t, { a, b });
  assert.deepEqual(await loadNodeRemote(http.entry("a"), "machine"), { label: "a" });
  assert.deepEqual(await loadNodeRemote(http.entry("b"), "machine"), { label: "b" });
  assert.deepEqual(await loadNodeRemote(http.entry("a"), "machine"), { label: "a" });
  assert.equal(http.requests.filter(url => url === "/a/remoteEntry.cjs").length, 1);
  assert.equal(http.requests.filter(url => url === "/b/remoteEntry.cjs").length, 1);
});

test.skipIf(Boolean(kernelMissing))("parallel Node containers with one published name fetch their own lazy chunks", skipReason(kernelMissing), async t => {
  const { path } = remoteBuild();
  const requests = [];
  const server = createServer(async (request, response) => {
    const parts = /^\/(a|b)\/([a-zA-Z0-9_.-]+)$/.exec(request.url);
    if (!parts) { response.writeHead(404).end(); return; }
    const [, source, file] = parts;
    requests.push([source, file]);
    try {
      response.end(await readFile(join(path, "node", file)));
    } catch { response.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.onTestFinished(() => new Promise(resolve => server.close(resolve)));
  const entry = source => `http://127.0.0.1:${server.address().port}/${source}/mf-manifest.json`;
  const [a, b] = await Promise.all([loadNodeRemote(entry("a"), "sharedMemory"), loadNodeRemote(entry("b"), "sharedMemory")]);
  assert.equal(typeof a?.int32View, "function");
  assert.equal(typeof b?.int32View, "function");
  assert.notEqual(a.int32View, b.int32View);
  await loadNodeRemote(entry("a"), "filesystem");
  assert.ok(requests.some(([from, file]) => from === "a" && file.startsWith("__federation_expose_filesystem")),
    "another source's init did not change the first source's lazy chunk routing");
  assert.ok(!requests.some(([from, file]) => from === "b" && file.startsWith("__federation_expose_filesystem")));
  for (const source of ["a", "b"]) {
    assert.equal(requests.filter(([from, file]) => from === source && file === "remoteEntry.js").length, 1);
    assert.ok(requests.some(([from, file]) => from === source && file.startsWith("__federation_expose_sharedMemory")));
  }
});

test("HTTP script remotes can switch one published global while earlier handles keep their container", async t => {
  const globalName = "script_remote_" + randomUUID().replaceAll("-", "");
  const a = await fixture(t, { label: "a" }, undefined, { globalName, type: "script" });
  const b = await fixture(t, { label: "b" }, undefined, { globalName, type: "script" });
  const http = await overHttp(t, { a, b });
  t.onTestFinished(() => { delete globalThis[globalName]; });
  assert.deepEqual(await loadNodeRemote(http.entry("a"), "machine"), { label: "a" });
  assert.deepEqual(await loadNodeRemote(http.entry("b"), "machine"), { label: "b" });
  assert.deepEqual(await loadNodeRemote(http.entry("a"), "machine"), { label: "a" });
  assert.equal(http.requests.filter(url => url === "/a/remoteEntry.cjs").length, 1);
  assert.equal(http.requests.filter(url => url === "/b/remoteEntry.cjs").length, 1);
});

test("a failed HTTP script entry releases its global for another source and for retry", async t => {
  const globalName = "script_retry_" + randomUUID().replaceAll("-", "");
  const a = await fixture(t, { label: "a" }, undefined, { globalName, type: "script" });
  const b = await fixture(t, { label: "b" }, undefined, { globalName, type: "script" });
  const source = await readFile(join(a.directory, "remoteEntry.cjs"));
  await writeFile(join(a.directory, "remoteEntry.cjs"), 'throw new Error("fixture entry failed");');
  const http = await overHttp(t, { a, b });
  t.onTestFinished(() => { delete globalThis[globalName]; });
  await assert.rejects(loadNodeRemote(http.entry("a"), "machine"), /fixture entry failed/);
  assert.deepEqual(await loadNodeRemote(http.entry("b"), "machine"), { label: "b" });
  await writeFile(join(a.directory, "remoteEntry.cjs"), source);
  assert.deepEqual(await loadNodeRemote(http.entry("a"), "machine"), { label: "a" });
});
