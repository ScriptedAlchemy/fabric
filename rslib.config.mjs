import { defineConfig } from "@rslib/core";
import { readFileSync } from "node:fs";

import { published as packages } from "./scripts/package-scope.mjs";

function preserveRuntimeUrls(config) {
  config.module.parser ??= {};
  config.module.parser.javascript = { ...config.module.parser.javascript, importMeta: false, url: false };
}

// npm omits the wasm32 binding on native hosts. Carry only its pinned install plan in the CLI.
function portableCompilerLock() {
  const { packages } = JSON.parse(readFileSync("package-lock.json", "utf8"));
  const binding = "@rspack/binding-wasm32-wasi";
  const selected = { "": { dependencies: { [binding]: packages["node_modules/" + binding].version } } };
  function include(name) {
    const key = "node_modules/" + name;
    if (selected[key]) return;
    const { version, integrity, resolved, dependencies } = packages[key];
    if (!integrity || !resolved) throw new Error("Missing compiler dependency pin for " + name);
    selected[key] = { version, integrity, resolved, dependencies };
    for (const child of Object.keys(dependencies ?? {})) include(child);
  }
  include(binding);
  return { lockfileVersion: 3, packages: selected };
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
    source: { entry: { main: "./packages/cli/command.ts" },
      define: { __FABRIC_WASI_LOCK__: JSON.stringify(portableCompilerLock()) } },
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
  }, {
    id: "session-host",
    source: { entry: { host: "./packages/cli/src/session-host-entry.ts" } },
    format: "esm",
    syntax: "esnext",
    output: {
      target: "node",
      filename: { js: "[name].mjs" },
      distPath: { root: "packages/cli/dist/session" },
      autoExternal: false,
      minify: true,
    },
    tools: {
      rspack(config) {
        config.externalsPresets = { ...config.externalsPresets, node: true };
        preserveRuntimeUrls(config);
        config.module.parser.javascript.dynamicImportMode = "eager";
        config.optimization.splitChunks = false;
      },
    },
  }),
});
