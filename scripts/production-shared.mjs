// Module Federation tree-shakes a shared package only when that package declares
// no side effects. A monolithic entry such as `unkernel` still emits its whole
// core chunk as a second fallback, so callers pass `treeShaking: false` for it.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function packageManifest(name) {
  const scoped = name.startsWith("@");
  const [scope, pkg] = scoped ? name.split("/") : [undefined, name];
  if (!pkg || (scoped && !scope)) return undefined;
  const directory = scoped ? join(scope, pkg) : pkg;
  let dir = dirname(fileURLToPath(import.meta.url));
  while (true) {
    const manifestPath = join(dir, "node_modules", directory, "package.json");
    if (existsSync(manifestPath)) return JSON.parse(readFileSync(manifestPath, "utf8"));
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function sideEffectFree(name) {
  return packageManifest(name)?.sideEffects === false;
}

function shakeShare(key, value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  if (value.import === false || Object.hasOwn(value, "treeShaking")) return value;
  const name = typeof value.packageName === "string" ? value.packageName : key;
  if (!sideEffectFree(name)) return value;
  return { ...value, treeShaking: true };
}

/** Enable shared-package tree shaking where the installed package supports it. */
export function productionShared(shared) {
  if (shared == null || Array.isArray(shared)) return shared;
  return Object.fromEntries(Object.entries(shared).map(([key, value]) => [key, shakeShare(key, value)]));
}
