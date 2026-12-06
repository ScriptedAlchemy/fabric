import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dependencies = {
  client: [],
  guest: [],
  provider: ["guest"],
};
const compositionRoots = [
  "packages/client/src/exposes/compute-remote",
  "packages/client/src/filesystem-client",
  "packages/client/src/workspace-session",
  "packages/guest/src/browser-ownership-model",
  "packages/guest/src/exposes/machine",
  "packages/guest/src/ownership-model",
  "packages/guest/src/saved-machine",
  "packages/guest/src/shared-memory",
  "packages/provider/src/provider",
  "scripts/",
  "demos/",
  "test/",
];

function packageOf(path) {
  return /^packages\/([^/]+)\//.exec(path)?.[1];
}

test("runtime package dependencies point toward the guest, never from the client", () => {
  const offenders = [];
  for (const [owner, allowed] of Object.entries(dependencies)) {
    const source = resolve(root, "packages", owner, "src");
    for (const entry of readdirSync(source, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/.test(entry.name)) continue;
      const file = resolve(entry.parentPath, entry.name);
      const path = relative(root, file).split(sep).join("/");
      const isCompositionRoot = compositionRoots.some(entry =>
        entry.endsWith("/") ? path.startsWith(entry) : path.replace(/\.[^.]+$/, "") === entry);
      const code = readFileSync(file, "utf8");
      for (const [, specifier] of code.matchAll(/\b(?:from\s*|(?:import|require)\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
        const target = specifier.startsWith(".") || specifier.startsWith("/") ?
          relative(root, resolve(dirname(file), specifier)).split(sep).join("/") : undefined;
        const dependency = /^@fabric\/([^/]+)/.exec(specifier)?.[1] ??
          (specifier === "#unkernel-fabric" ? "guest" : target && packageOf(target));
        if (target?.startsWith("lab/") || specifier.startsWith("@fabric/lab") ||
            (dependency && dependency !== owner && dependency !== "contract" && !allowed.includes(dependency) && !isCompositionRoot)) {
          offenders.push(`${path} imports ${specifier}`);
        }
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test("shared wire types come from @fabric/contract or the module that owns them", () => {
  const offenders = [];
  for (const owner of readdirSync(resolve(root, "packages"))) {
    const source = resolve(root, "packages", owner, "src");
    let entries;
    try { entries = readdirSync(source, { recursive: true, withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isFile() || !/\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/.test(entry.name)) continue;
      const path = relative(root, resolve(entry.parentPath, entry.name)).split(sep).join("/");
      if (/contract-pending/.test(entry.name) || /contract-pending/.test(readFileSync(resolve(entry.parentPath, entry.name), "utf8"))) {
        offenders.push(path);
      }
    }
  }
  assert.deepEqual(offenders, []);
});
