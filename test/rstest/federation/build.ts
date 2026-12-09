import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";

const path = process.env.FABRIC_RSTEST_DIRECTORY;
const origin = process.env.FABRIC_RSTEST_ORIGIN;
export const kernelMissing = !path && "needs a built Wasm kernel";

export function remoteBuild() {
  assert.ok(path && origin, "the Federation setup published its paths");
  return {
    path,
    disk: pathToFileURL(join(path, "node/mf-manifest.json")),
    http: new URL("/node/mf-manifest.json", origin),
    async requests() {
      return (await readFile(join(path, "requests"), "utf8")).split("\n");
    },
  };
}

export async function builtNativeAddons(path: string) {
  const addons = (await readdir(path, { recursive: true })).filter(file => file.endsWith(".node"));
  return addons.map(file => file.split(sep).join("/"));
}
