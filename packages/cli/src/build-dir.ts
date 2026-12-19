import { existsSync, readFileSync } from "node:fs";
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

export const nativeImageArch = process.arch === "x64" ? "x86_64" : process.arch;

/** The remotes and browser page: a checkout's dist, or remote/ in an installed CLI. */
export const buildDir = process.env.UNKERNEL_BUILD_DIR
  ? resolve(base, process.env.UNKERNEL_BUILD_DIR)
  : installed ? dirname(packagedRemote) : resolve(base, "dist");

export const nodeBuildDir = join(buildDir, "node");
export const nodeAssetBase = pathToFileURL(nodeBuildDir + sep);

/** The Node Federation manifest for the checkout or installed CLI. */
export function manifestUrl(): URL {
  return pathToFileURL(join(nodeBuildDir, "mf-manifest.json"));
}

/** Where benchmark records go by default: the checkout's results, or the working directory of an installed CLI. */
export const resultsDir = installed ? process.cwd() : resolve(base, "demos/cluster/results");

const packagedImage = join(packageRoot, "setup/build/native-vm/arm64");
export const bundledMac = installed && process.platform === "darwin" && process.arch === "arm64"
  && existsSync(join(packagedImage, "manifest.json"));
export const nativeImageDir = bundledMac && process.env.FABRIC_NATIVE_IMAGE_DIR === undefined
  ? packagedImage : nativeImageDirectory(base);
export const nativeOptions = { assetBase: nodeAssetBase, imageDir: nativeImageDir, checkoutHints: !installed };

/** What `fabric bench local|portable` runs and where it writes, for a checkout or an installed CLI. */
export const benchLocations = { nodeDir: pathToFileURL(`${nodeBuildDir}/`), nativeImageDir, resultsDir };

export const { version } = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { version: string };

export const location = `Fabric ${version} from the ${installed ? `installed package at ${packageRoot}` : `checkout at ${base}`}`;
