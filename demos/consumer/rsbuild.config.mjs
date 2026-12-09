// A separate application that consumes the federated machine at build time,
// for the browser and for Node. It shares nothing with the remote's build: the
// remote arrives through its manifest, as any Module Federation remote would.
//   UNKERNEL_REMOTE_ORIGIN=http://127.0.0.1:4173 npm run build
//   npm start
// The browser needs no runtime plugin: the web remote is an ES module
// container. Node loads script remotes through nodeRemotes, registered as a
// build-time runtime plugin.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rsbuild/core";

const here = dirname(fileURLToPath(import.meta.url));
const origin = process.env.UNKERNEL_REMOTE_ORIGIN ?? "http://127.0.0.1:4173";
const dist = process.env.CONSUMER_DIST ?? join(here, "dist");
// Guests with several vCPUs share memory between workers, which needs a
// cross-origin isolated page.
const isolation = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" };

const consumer = (environment, target, options) => pluginModuleFederation({ name: "fabric_consumer", ...options },
  { environment, target });

export default defineConfig({
  root: here,
  server: { host: "localhost", port: Number(process.env.PORT ?? 3300), headers: isolation },
  environments: {
    web: {
      source: { entry: { index: "./src/index.js" } },
      html: { title: "Fabric consumer" },
      output: { target: "web", distPath: { root: join(dist, "web") } },
      plugins: [consumer("web", "web", {
        remotes: { unkernel_remote: `unkernel_remote@${origin}/web/mf-manifest.json` },
        dts: { generateTypes: false, consumeTypes: { typesOnBuild: true } },
      })],
    },
    node: {
      source: { entry: { index: "./src/node.js" } },
      output: { target: "node", module: false, distPath: { root: join(dist, "node") } },
      plugins: [consumer("node", "node", {
        dts: false,
        remotes: { unkernel_remote: `unkernel_remote@${origin}/node/mf-manifest.json` },
        runtimePlugins: [fileURLToPath(import.meta.resolve("@fabric/client/node-remotes"))],
      })],
    },
  },
});
