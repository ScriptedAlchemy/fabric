import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "@rstest/core";
import { pathToFileURL } from "node:url";
import { createInstance } from "@module-federation/runtime";
import { nodeRemotes } from "../../../packages/client/src/node-remotes.ts";

test("the file-entry override leaves HTTP remotes to the standard runtime loader", () => {
  const origin = { options: { remotes: [{ name: "remote", entry: "https://remote.test/mf-manifest.json" }] } };
  assert.equal(nodeRemotes().loadEntry({ origin,
    remoteInfo: { name: "remote", entry: "https://cdn.test/assets/remoteEntry.js" } }), undefined);
});

test("a Node host loads a nested file remote entry from a manifest in a path with spaces", async t => {
  const directory = await mkdtemp(join(tmpdir(), "federation remote "));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "assets"));
  await writeFile(join(directory, "assets/remoteEntry.cjs"), `module.exports = {
    init() {},
    async get(name) {
      if (name !== "./example") throw new Error("Unexpected expose " + name);
      return () => ({ value: "nested remote loaded" });
    },
  };`);
  const name = "nested_" + randomUUID().replaceAll("-", "");
  const entry = pathToFileURL(join(directory, "mf-manifest.json")).href;
  await writeFile(join(directory, "mf-manifest.json"), JSON.stringify({
    name, metaData: { name, globalName: name, buildInfo: { buildVersion: "1" },
      remoteEntry: { path: "assets/", name: "remoteEntry.cjs", type: "commonjs-module" }, publicPath: "auto" },
    remotes: [], shared: [],
    exposes: [{ name: "example", path: "./example", assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } } }],
  }));
  const runtime = createInstance({ name: "host_" + name, plugins: [nodeRemotes()],
    remotes: [{ name, entry, type: "script" }] });
  assert.deepEqual(await runtime.loadRemote(name + "/example"), { value: "nested remote loaded" });
});
