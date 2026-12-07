import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@rsbuild/core";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";

const name = process.env.FABRIC_APPLICATION_NAME;
const out = process.env.FABRIC_APPLICATION_OUT;
const label = process.env.FABRIC_APPLICATION_LABEL;
if (!name || !out || !label) throw new Error("Application release name, output directory and label are required");

export default defineConfig({
  root: dirname(fileURLToPath(import.meta.url)),
  source: { entry: {}, define: { __APPLICATION_LABEL__: JSON.stringify(label) } },
  output: { cleanDistPath: true },
  environments: {
    node: {
      plugins: [pluginModuleFederation({
        name, filename: "remoteEntry.js", manifest: true, dts: false,
        exposes: { "./counter": "./src/counter.js", "./summary": "./src/summary.js" },
      }, { environment: "node", target: "node" })],
      output: { target: "node", module: false, distPath: { root: out } },
    },
  },
});
