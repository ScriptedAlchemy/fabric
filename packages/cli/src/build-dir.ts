import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { nativeImageDirectory } from "@fabric/guest/native-image";

function cliPackage(directory: string) {
  try { return (JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as { name?: unknown }).name === "@fabric/cli"; }
  catch { return false; }
}

// This module runs as src/build-dir.ts in a checkout, as dist/src/build-dir.js from an installed tarball, and bundled
// into the Node remote: dist/node in a checkout or remote/node in an installed CLI. The remote has other package.json
// files above it, so the package root is the nearest directory whose package.json names @fabric/cli, or the
// checkout's packages/cli above a checkout's remote.
export function findPackageRoot(start: string) {
  let nearest: string | undefined;
  for (let directory = start; ; directory = dirname(directory)) {
    if (cliPackage(directory)) return directory;
    if (cliPackage(join(directory, "packages/cli"))) return join(directory, "packages/cli");
    if (nearest === undefined && existsSync(join(directory, "package.json"))) nearest = directory;
    if (dirname(directory) === directory) break;
  }
  // A remote served from a separate build directory has no CLI package above it.
  if (nearest !== undefined) return nearest;
  throw new Error("@fabric/cli has no package.json above its modules");
}

const packageRoot = findPackageRoot(dirname(fileURLToPath(import.meta.url)));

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
