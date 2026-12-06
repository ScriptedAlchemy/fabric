// A Module Federation host whose entry adopts releases through fabricRemotes().
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rsbuild/core";

const here = dirname(fileURLToPath(import.meta.url));
const out = process.env.FABRIC_CONSUMER_OUT;
if (!out) throw new Error("FABRIC_CONSUMER_OUT is required");

export default defineConfig({
  root: here,
  source: { entry: { index: "./src/consumer.js" } },
  output: { cleanDistPath: true },
  environments: {
    node: {
      plugins: [pluginModuleFederation({
        name: "fabric_consumer",
        filename: "remoteEntry.js",
        remotes: {},
        dts: false,
        manifest: true,
      }, { environment: "node", target: "node" })],
      output: { target: "node", module: false, distPath: { root: out } },
    },
  },
});
