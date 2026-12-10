import { defineConfig } from "@rslib/core";

const packages = ["application", "bench", "cli", "client", "contract", "guest", "peer", "provider"];

function preserveRuntimeUrls(config) {
  config.module.parser ??= {};
  config.module.parser.javascript = { ...config.module.parser.javascript, importMeta: false, url: false };
}

export default defineConfig({
  lib: packages.map(name => ({
    id: name,
    format: "esm",
    bundle: false,
    autoExtension: false,
    source: {
      entry: { index: [`./packages/${name}/src/**/*.ts`, `!./packages/${name}/src/**/*.d.ts`] },
      // Standalone guests load outside the Federation container.
      ...(name === "guest" && { define: { __webpack_require__: "undefined", __webpack_public_path__: "undefined" } }),
    },
    outBase: `packages/${name}/src`,
    tools: { rspack: preserveRuntimeUrls },
    output: { cleanDistPath: false, distPath: { root: `packages/${name}/dist/src` } },
  })).concat({
    id: "guest-vendor",
    format: "esm",
    source: { entry: { "9p": "./packages/guest/vendor/9p.mjs", snapshot: "./packages/guest/vendor/snapshot.mjs" } },
    output: {
      target: "node",
      filename: { js: "[name].mjs" },
      distPath: { root: "packages/guest/dist/vendor" },
      copy: ["9p", "snapshot"].map(name => ({ from: `./packages/guest/vendor/${name}.d.mts`, to: `${name}.d.mts` })),
    },
  }, {
    id: "command",
    source: { entry: { main: "./packages/cli/command.ts" } },
    format: "esm",
    syntax: "esnext",
    autoExtension: false,
    banner: { js: "#!/usr/bin/env node" },
    output: {
      target: "node",
      filename: { js: "[name].mjs" },
      distPath: { root: "packages/cli/dist/cli" },
      autoExternal: false,
      minify: true,
    },
    tools: {
      rspack(config) {
        // One CLI artifact. Dynamic command imports still defer module execution.
        config.externalsPresets = { ...config.externalsPresets, node: true };
        preserveRuntimeUrls(config);
        config.module.parser.javascript.dynamicImportMode = "eager";
        config.optimization.splitChunks = false;
      },
    },
  }),
});
