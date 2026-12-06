import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createInstance } from "@module-federation/enhanced/runtime";
import { artifactPlugin } from "../federation/artifact-plugin.mjs";

test("a redirected manifest supplies the final asset directory, including for a cached snapshot", async () => {
  const id = randomUUID().replaceAll("-", "");
  const name = "redirected_" + id;
  const registered = `https://registry.test/${id}/mf-manifest.json`;
  const redirected = `https://cdn.test/releases/${id}/mf-manifest.json?signature=example`;
  const assetBase = new URL(".", redirected).href;
  let reads = 0;
  const manifest = { metaData: { globalName: name, buildInfo: { buildVersion: "1" },
    remoteEntry: { path: "entries/", name: "remoteEntry.js", type: "script" }, publicPath: "auto" },
    remotes: [], shared: [], exposes: [{ name: "example", path: "./example",
      assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } } }] };

  for (const host of ["first", "cached"]) {
    const runtime = createInstance({ name: host + "_" + id,
      remotes: [{ name, entry: registered, type: "script" }],
      plugins: [artifactPlugin({
        read: async url => {
          assert.equal(url.href, registered);
          reads++;
          // Fetch exposes the final response URL after following a redirect.
          return Object.defineProperty(Response.json(manifest), "url", { value: redirected });
        },
        loadEntry({ remoteInfo }) {
          assert.equal(remoteInfo.entry, new URL("entries/remoteEntry.js", assetBase).href);
          let base;
          return { init(_, __, options) {
            base = options.plugins.find(plugin => plugin.name === "unkernel_asset_base")?.assetBase;
          }, async get() { return () => ({ asset: new URL("unkernel.wasm", base).href }); } };
        },
      })] });
    assert.deepEqual(await runtime.loadRemote(name + "/example"), { asset: new URL("unkernel.wasm", assetBase).href });
  }
  assert.equal(reads, 1, "the second host should reuse the manifest snapshot without fetching it again");
});
