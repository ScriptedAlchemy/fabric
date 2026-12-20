import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { published } from "../packages/cli/src/release-packages.ts";
export { nativePackageName, nativePlatforms, published, publishedNames } from "../packages/cli/src/release-packages.ts";

export const root = fileURLToPath(new URL("../", import.meta.url));

/** Include the selected workspaces and their transitive workspace dependencies. */
export function selectedPackages(requested = published) {
  if (!Array.isArray(requested) || requested.length === 0) throw new TypeError("Select at least one package to pack");
  const selected = new Set();
  const visiting = new Set();
  function include(value) {
    const name = typeof value === "string" ? value.replace(/^@fabric\//, "") : value;
    if (!published.includes(name)) throw new TypeError(`Unknown Fabric package ${String(value)}`);
    if (selected.has(name)) return;
    if (visiting.has(name)) throw new Error(`Workspace dependency cycle at ${name}`);
    visiting.add(name);
    const manifest = JSON.parse(readFileSync(join(root, "packages", name, "package.json"), "utf8"));
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (dependency.startsWith("@fabric/")) include(dependency);
    }
    visiting.delete(name);
    selected.add(name);
  }
  for (const name of requested) include(name);
  return [...selected];
}
