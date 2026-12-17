import { createRequire } from "node:module";
import { dirname } from "node:path";
import { RELEASE_NAME_PLACEHOLDER as name } from "@fabric/client/release/bytes";

export async function compileTasks(entries: Readonly<Record<string, string>>, directory: string): Promise<void> {
  const exposes = Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b, "en")));
  const first = Object.values(exposes)[0];
  if (!first) throw new Error("Provide at least one task entry.");
  const load = createRequire(import.meta.url);
  const { rspack }: typeof import("@rspack/core") = load("@rspack/core");
  await new Promise<void>((resolve, reject) => {
    rspack({
      context: dirname(first), entry: {}, mode: "production", target: "async-node", devtool: false,
      resolve: {
        extensions: [".ts", ".mts", ".cts", ".mjs", ".js", ".cjs", ".json"],
        extensionAlias: { ".js": [".js", ".ts"], ".mjs": [".mjs", ".mts"], ".cjs": [".cjs", ".cts"] },
      },
      module: { rules: [{
        test: /\.[cm]?ts$/, loader: "builtin:swc-loader",
        options: { jsc: { parser: { syntax: "typescript" }, target: "es2022" } },
      }] },
      output: { path: directory, uniqueName: name, library: { type: "commonjs-module" }, chunkFilename: `[id]${name}.js` },
      plugins: [new rspack.container.ModuleFederationPlugin({
        name, filename: "remoteEntry.js", manifest: true, library: { type: "commonjs-module" }, exposes,
        implementation: load.resolve("@module-federation/runtime-tools"),
        runtimePlugins: [load.resolve("@module-federation/node/runtimePlugin")],
      })],
    }, (error, stats) => {
      if (error) reject(error);
      else if (!stats) reject(new Error("Rspack returned no build result."));
      else if (stats.hasErrors()) reject(new Error(stats.toString({ all: false, errors: true })));
      else resolve();
    });
  });
}
