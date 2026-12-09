import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "@rstest/core";
import { pathToFileURL } from "node:url";
import { bootNodeMachine, loadNodeRemote } from "../../../packages/client/src/node.ts";

async function fixture(t, machine, loading) {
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
    metaData: { globalName: key + "_container", buildInfo: { buildVersion: "1" },
      remoteEntry: { path: "", name: "remoteEntry.cjs", type: "commonjs-module" }, publicPath: "auto" },
    remotes: [], shared: [], exposes: [{ name: "machine", path: "./machine",
      assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } } }],
  }));
  return { entry: pathToFileURL(join(directory, "mf-manifest.json")), state };
}

test("an already cancelled Node boot rejects before resolving its remote", async () => {
  const reason = new Error("cancelled before boot");
  await assert.rejects(bootNodeMachine("not a manifest URL", { signal: AbortSignal.abort(reason) }), error => error === reason);
});

test("a queued Node boot cancels before the active load finishes and never loads its remote", async t => {
  const loading = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  const firstFixture = await fixture(t, { async boot() { return "first guest"; } }, loading);
  let boots = 0;
  const secondFixture = await fixture(t, { async boot() { boots++; } });
  const first = bootNodeMachine(firstFixture.entry);
  await loading.started.promise;
  const controller = new AbortController(), reason = new Error("cancelled while queued");
  const second = bootNodeMachine(secondFixture.entry, { signal: controller.signal });
  let settled = false;
  second.then(() => { settled = true; }, () => { settled = true; });
  const rejected = assert.rejects(second, error => error === reason);
  controller.abort(reason);
  await new Promise(setImmediate);
  const rejectedBeforeActiveLoadFinished = settled;
  loading.release.resolve();
  assert.equal(await first, "first guest");
  await rejected;
  await loadNodeRemote(firstFixture.entry, "machine");
  assert.equal(rejectedBeforeActiveLoadFinished, true, "a cancelled request must not wait behind the active load");
  assert.equal(secondFixture.state.loads, 0, "a cancelled queued request must not load its remote later");
  assert.equal(boots, 0);
});
