import { createHash } from "node:crypto";
import { buildSdk } from "./scripts/build-sdk.mjs";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rsbuild/core";

const require = createRequire(import.meta.url);
const dist = process.env.UNKERNEL_BUILD_DIR ?? "dist";
const unkernelVersion = require("unkernel/package.json").version;
// The remote ships only kernels built from the third_party/unkernel subtree:
// build/unkernel.wasm from scripts/build-kernel.sh, or a local variant selected
// with UNKERNEL_KERNEL_FILE. Never the npm package's stock kernel.
const kernelFile = resolve(process.env.UNKERNEL_KERNEL_FILE ?? "build/unkernel.wasm");
if (!existsSync(kernelFile)) {
  throw new Error(`No subtree kernel at ${kernelFile}. Build it with scripts/build-kernel.sh, or set UNKERNEL_KERNEL_FILE to one it built.`);
}
const kernelAsset = { from: kernelFile, to: "unkernel.wasm" };

const stateFile = process.env.UNKERNEL_STATE_FILE && realpathSync(process.env.UNKERNEL_STATE_FILE);
const providerUrl = process.env.UNKERNEL_PROVIDER_URL;
const startupFile = process.env.UNKERNEL_STARTUP_FILE && realpathSync(process.env.UNKERNEL_STARTUP_FILE);
const inlineAlias = { "#unkernel-inline": resolve("third_party/unkernel/js/core/instance.ts") };
const stateAlias = stateFile ? { "#unkernel-saved-state": stateFile } : {};

const bundledModule = new WebAssembly.Module(readFileSync(kernelFile));
const userPageGrants = WebAssembly.Module.imports(bundledModule).some(i => i.module === "unkernel" && i.name === "kw_host_user_page_grant");
const hasSmpPatch = WebAssembly.Module.customSections(bundledModule, "unkernel.kernel.smp.kwpatch").length !== 0;
const smpAssetName = hasSmpPatch ? "unkernel-smp.wasm.gz" : kernelAsset.to;
const kernelAssets = [kernelAsset];
const sdkDist = buildSdk(kernelFile);
const companion = resolve("build/unkernel-memory64.wasm");
let bankedImage = null;
if (!process.env.UNKERNEL_KERNEL_FILE) {
  if (!existsSync(companion)) throw new Error(`Missing ${companion}. Run scripts/build-kernel.sh to build the default kernel and its memory64 companion.`);
  const bytes = readFileSync(companion);
  const [limit] = WebAssembly.Module.customSections(new WebAssembly.Module(bytes), "unkernel.smp-cpus");
  bankedImage = { name: "unkernel-memory64.wasm", digest: createHash("sha256").update(bytes).digest("hex"), cpus: new DataView(limit).getUint32(0, true) };
  kernelAssets.push({ from: companion, to: bankedImage.name });
}
if (hasSmpPatch) {
  const { smpKernelFromBundle } = await import(pathToFileURL(join(dirname(require.resolve("unkernel/package.json")), "dist/_chunks/core.mjs")).href);
  kernelAssets.push({ from: kernelFile, to: smpAssetName, async transform(bytes) {
    const smp = await smpKernelFromBundle(bytes);
    if (!smp) throw new Error("The bundled SMP patch disappeared during the build");
    return gzipSync(smp, { level: 6 });
  } });
}
const cpuSection = WebAssembly.Module.customSections(bundledModule, "unkernel.smp-cpus")[0];
// scripts/build-kernel.sh records CONFIG_NR_CPUS in every bundle it builds.
if (!cpuSection) {
  throw new Error(`${kernelFile} has no unkernel.smp-cpus section, so it was not built by scripts/build-kernel.sh from third_party/unkernel.`);
}
const bundledCpuLimit = new DataView(cpuSection).getUint32(0, true);
const nodeAliases = {
  ...inlineAlias,
  ...stateAlias,
  "#unkernel-core": join(sdkDist, "_chunks/core.mjs"),
  "#unkernel-banked": join(sdkDist, "node.mjs"),
  "#unkernel-platform": join(dirname(require.resolve("unkernel/package.json")), "dist/_chunks/node.mjs"),
};

function remote(environment, target, exposes, extra = {}) {
  return pluginModuleFederation({
    name: process.env.UNKERNEL_REMOTE_NAME ?? "unkernel_remote",
    filename: "remoteEntry.js",
    ...extra,
    exposes: {
      "./machine": "./packages/guest/src/exposes/machine.ts",
      "./filesystem": "./packages/client/src/filesystem-client.ts",
      "./ownershipModel": "./packages/guest/src/ownership-model.ts",
      ...(stateFile && { "./state": "./packages/guest/src/saved-machine.ts" }),
      ...(startupFile && { "./startup": startupFile }),
      ...(providerUrl && { "./compute": "./packages/client/src/exposes/compute-remote.ts" }),
      ...exposes,
    },
    // The SDK is shared at its exact version and bundled as the fallback. A
    // container with shares also accepts per-load plugins from its host.
    shared: { unkernel: { singleton: true, version: unkernelVersion, requiredVersion: unkernelVersion } },
    dts: false,
    manifest: true,
  }, { environment, target });
}

export default defineConfig({
  source: { entry: {}, define: { __UNKERNEL_BANKED_IMAGE__: JSON.stringify(bankedImage), __UNKERNEL_BUNDLED_SMP_ASSET__: JSON.stringify(smpAssetName), __UNKERNEL_USER_PAGE_GRANTS__: JSON.stringify(userPageGrants), __UNKERNEL_PROVIDER_URL__: JSON.stringify(providerUrl ?? ""), __UNKERNEL_BUNDLED_CPU_LIMIT__: JSON.stringify(bundledCpuLimit) } },
  output: { cleanDistPath: !process.env.UNKERNEL_BUILD_DIR },
  server: { cors: { origin: /^https?:\/\/127\.0\.0\.1(:\d+)?$/ } },
  environments: {
    node: {
      resolve: { alias: { ...nodeAliases, "#unkernel-fabric": resolve("packages/guest/src/node.ts") } },
      plugins: [remote("node", "node", {
        "./sharedMemory": "./packages/guest/src/shared-memory.ts",
        "./provider": "./packages/provider/src/provider.ts",
        "./workspace": "./packages/client/src/workspace-session.ts",
      })],
      output: { target: "node", module: false, copy: [...kernelAssets, {
        from: "native/metal-codec.metal", to: "metal-page-codec.metal",
      }], distPath: { root: join(dist, "node") } },
    },
    lab: {
      resolve: { alias: { ...nodeAliases, "#unkernel-fabric": resolve("lab/federation/fabric/node.mjs") } },
      plugins: [remote("lab", "node", {
        "./machine": "./lab/federation/machine.mjs",
        "./memory": "./lab/federation/memory.mjs",
      })],
      output: { target: "node", module: false, copy: [...kernelAssets, {
        from: "native/metal-codec.metal", to: "metal-page-codec.metal",
      }], distPath: { root: join(dist, "lab") } },
    },
    labWorker: {
      source: { entry: { "cluster-cpu-worker": "./third_party/unkernel/js/node/cpu-entry.ts", "group-worker": "./lab/federation/fabric/group-worker.mjs" } },
      output: {
        target: "node", module: false,
        filename: { js: "[name].js" },
        distPath: { root: join(dist, "lab/worker"), js: "" },
      },
      performance: { chunkSplit: { strategy: "all-in-one" } },
    },
    web: {
      resolve: { alias: { ...inlineAlias, ...stateAlias, "#unkernel-banked": join(sdkDist, "web.mjs"), "#unkernel-fabric": resolve("packages/guest/src/web.ts") } },
      // An ES module container: standard consumers import() it and preload its
      // module chunks with modulepreload, each resolved from the entry's URL.
      plugins: [remote("web", "web", { "./persistentOwnershipModel": "./packages/guest/src/browser-ownership-model.ts" },
        { library: { type: "module" } })],
      output: { target: "web", module: true, minify: false, assetPrefix: "auto", copy: kernelAssets, distPath: { root: join(dist, "web") } },
    },
    client: {
      source: { entry: { index: "./packages/client/src/app.ts" } },
      output: {
        target: "web",
        distPath: { root: join(dist, "client") },
        copy: [{ from: "packages/client/src/disk-worker.ts", to: "disk-worker.js",
          transform: bytes => stripTypeScriptTypes(bytes.toString("utf8")) }],
      },
      html: { template: "./packages/client/src/browser.html" },
    },
  },
  tools: {
    rspack(config, { environment }) {
      if (["node", "web", "lab"].includes(environment.name)) config.entry = {};
      config.module.rules.push({ resourceQuery: /^\?workerSource$/, type: "asset/source" });
      if (environment.name === "web") {
        // URL-keyed chunks allow the same page to switch remote origins.
        config.output.chunkFormat = "module";
        config.output.chunkLoading = "import";
      }
      if (stateFile) config.module.rules.push({
        include: [stateFile], type: "asset/resource",
        generator: { filename: "state/[contenthash].uks", publicPath: "" },
      });
      if (userPageGrants) config.module.rules.push({
        include: [resolve("third_party/unkernel/js/core/gl.ts")],
        parser: { importDynamic: false },
      });
      config.module.rules.push({
        test: /(?:unkernel|sdk-[^/\\]+)[\\/]dist[\\/](node|web)\.mjs$/,
        parser: { url: false },
      }, {
        test: /(?:unkernel|sdk-[^/\\]+)[\\/]dist[\\/]_chunks[\\/]core\.mjs$/,
        parser: { importDynamic: false },
      });
    },
  },
});
