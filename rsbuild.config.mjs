import { createHash } from "node:crypto";
import { buildSdk } from "./scripts/build-sdk.mjs";
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { ModuleFederationPlugin } from "@module-federation/enhanced/rspack";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { createSSRMFConfig, patchSSRRspackConfig } from "@module-federation/rsbuild-plugin/utils";
import { defineConfig } from "@rsbuild/core";
import { federationStamp } from "./scripts/federation-inputs.mjs";
import { productionShared } from "./scripts/production-shared.mjs";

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
const startupFile = process.env.UNKERNEL_STARTUP_FILE && realpathSync(process.env.UNKERNEL_STARTUP_FILE);
const stateAlias = stateFile ? { "#unkernel-saved-state": stateFile } : {};

const bundledModule = new WebAssembly.Module(readFileSync(kernelFile));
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
  ...stateAlias,
  "#unkernel-core": join(sdkDist, "_chunks/core.mjs"),
  "#unkernel-sdk": join(sdkDist, "node.mjs"),
  "#unkernel-platform": join(dirname(require.resolve("unkernel/package.json")), "dist/_chunks/node.mjs"),
};

function remote(exposes, extra = {}) {
  const name = process.env.UNKERNEL_REMOTE_NAME ?? "unkernel_remote";
  return {
    name,
    filename: "remoteEntry.js",
    ...extra,
    exposes: {
      "./machine": "./packages/guest/src/exposes/machine.ts",
      "./filesystem": "./packages/client/src/filesystem-client.ts",
      ...(stateFile && { "./state": "./packages/guest/src/saved-machine.ts" }),
      ...(startupFile && { "./startup": startupFile + "?exclude-mf-dts=true" }),
      ...exposes,
    },
    // Shared at its exact version and bundled as the eager fallback. A container
    // with shares also accepts per-load plugins from its host. treeShaking stays
    // off: the npm entry is one core chunk, so an independent fallback would
    // ship that chunk again, kernel worker included.
    shared: productionShared({
      unkernel: { singleton: true, version: unkernelVersion, requiredVersion: unkernelVersion, treeShaking: false },
    }),
    dts: name === "unkernel_remote" && {
      tsConfigPath: "./tsconfig.federation.json",
      consumeTypes: false,
      generateTypes: { abortOnError: true, deleteTypesFolder: true },
    },
    manifest: true,
  };
}

export const fabricConfig = ({ nodeExposes = {}, define = {} } = {}) => defineConfig({
  plugins: [{
    name: "fabric:invalidate-federation-stamp",
    setup(api) {
      api.onBeforeBuild(() => rmSync(join(dist, federationStamp), { force: true }));
    },
  }],
  source: { entry: {}, define: { __UNKERNEL_BANKED_IMAGE__: JSON.stringify(bankedImage), __UNKERNEL_BUNDLED_SMP_ASSET__: JSON.stringify(smpAssetName), __UNKERNEL_BUNDLED_CPU_LIMIT__: JSON.stringify(bundledCpuLimit), ...define } },
  output: { cleanDistPath: !process.env.UNKERNEL_BUILD_DIR },
  server: { cors: { origin: /^https?:\/\/127\.0\.0\.1(:\d+)?$/ } },
  environments: {
    node: {
      resolve: { alias: { ...nodeAliases, "#unkernel-fabric": resolve("packages/guest/src/node.ts") } },
      output: { target: "node", module: false, copy: kernelAssets, distPath: { root: join(dist, "node") } },
      tools: {
        rspack(config) {
          // The Rsbuild Node preset disables DTS. Keep its Node defaults and enable DTS.
          const nodeRemote = remote({
            "./control": "./packages/cli/src/exposes/control.ts",
            "./run": "./packages/guest/src/exposes/run.ts",
            "./sharedMemory": "./packages/guest/src/shared-memory.ts",
            "./span": "./packages/cli/src/exposes/span.ts",
            ...nodeExposes,
          });
          const options = { ...createSSRMFConfig(nodeRemote), dts: nodeRemote.dts,
            runtimePlugins: [resolve("packages/guest/src/node-chunk-base.ts")] };
          patchSSRRspackConfig(config, options, "", "rsbuild", false, false);
          config.plugins.push(new ModuleFederationPlugin(options));
        },
      },
    },
    web: {
      resolve: { alias: { ...stateAlias, "#unkernel-sdk": join(sdkDist, "web.mjs"), "#unkernel-fabric": resolve("packages/guest/src/web.ts") } },
      // An ES module container: standard consumers import() it and preload its
      // module chunks with modulepreload, each resolved from the entry's URL.
      plugins: [pluginModuleFederation(remote({}, { library: { type: "module" } }), { environment: "web" })],
      // Minify stays off so this ES module container keeps import.meta.url kernel
      // locations. Production still tree-shakes; see tools.rspack below.
      output: { target: "web", module: true, minify: false, assetPrefix: "auto", copy: kernelAssets, distPath: { root: join(dist, "web") } },
    },
    client: {
      source: { entry: {
        index: "./packages/client/src/app.ts",
        "disk-worker": { import: "./packages/client/src/disk-worker.ts", filename: "disk-worker.js", html: false },
      } },
      output: {
        target: "web",
        distPath: { root: join(dist, "client") },
      },
      html: { template: "./packages/client/src/browser.html" },
    },
  },
  tools: {
    rspack(config, { environment, rspack }) {
      if (["node", "web"].includes(environment.name)) {
        config.entry = {};
        config.plugins.push(new rspack.SwcJsMinimizerRspackPlugin({
          test: /remoteEntry\.js$/,
          extractComments: false,
          minimizerOptions: { compress: false, mangle: true, format: { comments: "some" } },
        }));
      }
      if (environment.name === "node") {
        // Concatenation emits the absolute path of the shared fallback in chunk comments.
        config.optimization.concatenateModules = false;
        config.module.rules.push({ include: [resolve("packages/cli/src/build-dir.ts")], sideEffects: false });
        config.plugins.push(new rspack.DefinePlugin({
          "import.meta.url": 'require("node:url").pathToFileURL(__filename).href',
        }));
      }
      // `output.minify: false` only disables the minimizer. Production mode still
      // drops unused exports, including on the unminified web remote.
      if (config.mode === "production" || environment.name === "node") {
        config.optimization ??= {};
        config.optimization.usedExports = true;
        config.optimization.sideEffects = true;
        config.optimization.providedExports = true;
        config.optimization.innerGraph = true;
      }
      config.module.rules.push({ resourceQuery: /^\?workerSource$/, type: "asset/source" });
      if (stateFile) config.module.rules.push({
        include: [stateFile], type: "asset/resource",
        generator: { filename: "state/[contenthash].uks", publicPath: "" },
      });
      config.module.rules.push({
        test: /(?:unkernel|sdk-[^/\\]+)[\\/]dist[\\/](node|web)\.mjs$/,
        parser: { url: false, ...(environment.name === "web" && { importMeta: false }) },
      }, {
        test: /(?:unkernel|sdk-[^/\\]+)[\\/]dist[\\/]_chunks[\\/]core\.mjs$/,
        parser: { importDynamic: false, ...(environment.name === "web" && { importMeta: false }) },
      });
    },
  },
});

export default defineConfig(() => fabricConfig());
