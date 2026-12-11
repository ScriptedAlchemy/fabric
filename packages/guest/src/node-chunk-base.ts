import type { ModuleFederationRuntimePlugin } from "@module-federation/runtime";
import stockNodeRuntime from "@module-federation/node/runtimePlugin";

export default function nodeChunkBase(): ModuleFederationRuntimePlugin {
  const stock = stockNodeRuntime();
  let installed = false;
  return {
    // Federation can share a runtime instance between containers built under
    // the same published name. Chunk handlers still belong to each bundle.
    ...stock,
    name: `unkernel_node_chunks_${crypto.randomUUID()}`,
    beforeInit(args) {
      if (installed) return args;
      installed = true;
      const bundler = __webpack_require__;
      const init = bundler?.initContainer;
      if (!bundler || !init) throw new Error("The Node remote has no container initializer");
      bundler.initContainer = (...options) => {
        // Only this container's initializer sees its options; beforeInit
        // can fire for every bundle sharing the published runtime name.
        const artifacts = options[2]?.plugins?.find(plugin => plugin.name === "unkernel_asset_base");
        if (typeof artifacts?.assetBase === "string") __webpack_public_path__ = artifacts.assetBase;
        return init(...options);
      };
      return stock.beforeInit!(args);
    },
  };
}
