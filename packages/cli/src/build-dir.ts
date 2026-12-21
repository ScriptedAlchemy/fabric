import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { nativeImageDirectory } from "@fabric/guest/native-image";

// This module runs as src/build-dir.ts in a checkout and as dist/src/build-dir.js
// from an installed tarball, so the package root is the nearest package.json.
let packageRoot = dirname(fileURLToPath(import.meta.url));
while (!existsSync(join(packageRoot, "package.json"))) {
  const parent = dirname(packageRoot);
  if (parent === packageRoot) throw new Error("@fabric/cli has no package.json above its modules");
  packageRoot = parent;
}

const packagedRemote = join(packageRoot, "remote/node");

/** A packed @fabric/cli carries the Node remote and its Wasm kernels in remote/node. */
export const installed = existsSync(join(packagedRemote, "mf-manifest.json"));

/** UNKERNEL_BUILD_DIR and FABRIC_NATIVE_IMAGE_DIR are relative to the checkout, or to the working directory of an installed CLI. */
export const checkoutRoot = resolve(packageRoot, "../..");
const base = installed ? process.cwd() : checkoutRoot;

export const mainModule = join(packageRoot, "dist/cli/main.mjs");
export const sessionHostModule = join(packageRoot, "dist/session/host.mjs");

export const { version } = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { version: string };

/** The remotes and browser page: a checkout's dist, or remote/ in an installed CLI. */
export const buildDir = process.env.UNKERNEL_BUILD_DIR
  ? resolve(base, process.env.UNKERNEL_BUILD_DIR)
  : installed ? dirname(packagedRemote) : resolve(base, "dist");

export const nodeBuildDir = join(buildDir, "node");
export const nodeAssetBase = pathToFileURL(nodeBuildDir + sep);

function installedPlatformDirectory() {
  if (!installed || process.env.UNKERNEL_BUILD_DIR) return;
  const name = `@fabric/native-${process.platform}-${process.arch}`;
  let manifest: string;
  try {
    manifest = createRequire(import.meta.url).resolve(`${name}/package.json`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return;
    throw error;
  }
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  if (pkg.name !== name || pkg.version !== version) {
    throw new Error(`Expected ${name} version ${version}, found ${pkg.name} ${pkg.version}. Reinstall @fabric/cli with optional dependencies enabled.`);
  }
  return dirname(manifest);
}

export const nativePackageDir = installedPlatformDirectory();
export const nativeAssetBase = pathToFileURL((nativePackageDir ?? nodeBuildDir) + sep);
export const bazelDir = join(nativePackageDir ?? buildDir, "bazel");

/** The Node Federation manifest for the checkout or installed CLI. */
export function manifestUrl(): URL {
  return pathToFileURL(join(nodeBuildDir, "mf-manifest.json"));
}

/** Where benchmark records go by default: the checkout's results, or the working directory of an installed CLI. */
export const resultsDir = installed ? process.cwd() : resolve(base, "demos/cluster/results");

export const nativeImageDir = nativePackageDir && process.env.FABRIC_NATIVE_IMAGE_DIR === undefined
  ? nativeImageDirectory(nativePackageDir, undefined, "native-vm") : nativeImageDirectory(base);
export const nativeOptions = { assetBase: nativeAssetBase, imageDir: nativeImageDir, checkoutHints: !installed };

/** What `fabric bench local|portable` runs and where it writes, for a checkout or an installed CLI. */
export const benchLocations = { nodeDir: pathToFileURL(`${nodeBuildDir}/`), nativeAssetBase, nativeImageDir, resultsDir };

export const location = `Fabric ${version} from the ${installed ? `installed package at ${packageRoot}` : `checkout at ${base}`}`;
