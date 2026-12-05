import path from "node:path";
import config from "./rsbuild.config.ts";

const parallel = process.env.FABRIC_LOADER_PARALLEL === "1";

const app = config.environments.app;
const configure = app.tools.rspack;
app.tools.rspack = (incoming, context) => {
  const resolved = configure(incoming, context);
  for (const rule of resolved.module.rules) {
    if (rule.loader?.endsWith("/po-catalog-loader.ts")) {
      delete rule.loader;
      rule.use = [{ loader: path.resolve(".fabric-loader.mjs"), options: { kind: "catalog" }, parallel }];
    }
    for (const loader of rule.use ?? []) {
      const kind = loader.loader === "@mdx-js/loader" ? "mdx"
        : loader.loader?.endsWith("/peggy-loader.ts") ? "grammar" : undefined;
      if (kind) {
        loader.loader = path.resolve(".fabric-loader.mjs");
        loader.options = { kind };
        loader.parallel = parallel;
      }
    }
  }
  resolved.plugins.push({
    apply(compiler) {
      compiler.hooks.done.tap("FabricBuildReceipt", stats => {
        console.log("FABRIC_RSPACK " + JSON.stringify({
          modules: Array.from(stats.compilation.modules).length,
          compilationMs: stats.endTime - stats.startTime,
        }));
      });
    },
  });
  return resolved;
};
export default config;
