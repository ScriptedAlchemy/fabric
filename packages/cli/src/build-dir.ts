import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// This module runs as src/build-dir.ts in a checkout and as dist/src/build-dir.js
// from an installed tarball, so the package root is the nearest package.json.
let packageRoot = dirname(fileURLToPath(import.meta.url));
while (!existsSync(join(packageRoot, "package.json"))) {
  const parent = dirname(packageRoot);
  if (parent === packageRoot) throw new Error("@fabric/cli has no package.json above its modules");
  packageRoot = parent;
}

/** The CLI entry module: main.ts in a checkout, main.js in an installed tarball. */
export const mainModule = fileURLToPath(new URL(`./main${extname(import.meta.url)}`, import.meta.url));

const packagedRemote = join(packageRoot, "remote/node");

/** A packed @fabric/cli carries the Node remote and its Wasm kernels in remote/node. */
export const installed = existsSync(join(packagedRemote, "mf-manifest.json"));

/** UNKERNEL_BUILD_DIR and FABRIC_NATIVE_IMAGE_DIR are relative to the checkout, or to the working directory of an installed CLI. */
const base = installed ? process.cwd() : resolve(packageRoot, "../..");

export const nativeImageArch = process.arch === "x64" ? "x86_64" : process.arch;

export const nodeBuildDir = process.env.UNKERNEL_BUILD_DIR
  ? resolve(base, process.env.UNKERNEL_BUILD_DIR, "node")
  : installed ? packagedRemote : resolve(base, "dist/node");

/** The browser app and remotes that fabric open serves. */
export const browserBuildDir = resolve(base, process.env.UNKERNEL_BUILD_DIR ?? "dist");

export const nativeImageDir = resolve(base, process.env.FABRIC_NATIVE_IMAGE_DIR ?? `build/native-vm/${nativeImageArch}`);

const { version } = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { version: string };

export const location = `Fabric ${version} from the ${installed ? `installed package at ${packageRoot}` : `checkout at ${base}`}`;
