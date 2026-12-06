// Builds one placeholder-named release. The smoke stamps the manifest digest into the cache.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rsbuild/core";

const here = dirname(fileURLToPath(import.meta.url));
const name = process.env.FABRIC_REMOTE_NAME;
const out = process.env.FABRIC_RELEASE_OUT;
const label = process.env.FABRIC_RELEASE_LABEL;
if (!name || !out || !label) throw new Error("FABRIC_REMOTE_NAME, FABRIC_RELEASE_OUT and FABRIC_RELEASE_LABEL are required");

const exposes = {
  "./run": "./src/run.js",
  ...(process.env.FABRIC_EXPOSE_SNAPSHOTS === "1" ? { "./snapshots": "./src/snapshots.js" } : {}),
  ...(process.env.FABRIC_EXPOSE_LAZY === "1" ? { "./lazy": "./src/lazy.js" } : {}),
};
// A shared module is loaded by the container's own runtime, like a lazy chunk.
const shared = process.env.FABRIC_EXPOSE_LAZY === "1" ? { "fast-deep-equal": { singleton: false, requiredVersion: false } } : {};

export default defineConfig({
  root: here,
  source: { entry: {}, define: { __FABRIC_RELEASE_LABEL__: JSON.stringify(label) } },
  output: { cleanDistPath: true },
  environments: {
    node: {
      plugins: [pluginModuleFederation({
        name,
        filename: "remoteEntry.js",
        exposes,
        // FABRIC_RELEASE_NO_SHARED leaves the key out entirely, as a release with nothing to share would.
        ...(process.env.FABRIC_RELEASE_NO_SHARED === "1" ? {} : { shared }),
        dts: false,
        manifest: true,
      }, { environment: "node", target: "node" })],
      output: { target: "node", module: false, distPath: { root: out } },
    },
  },
});
