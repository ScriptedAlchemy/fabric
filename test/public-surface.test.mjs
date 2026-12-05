import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const lab = resolve(root, "lab");
const inLab = path => path === lab || path.startsWith(lab + sep);

function sourceFiles(directory, all = false) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { recursive: true, withFileTypes: true }).flatMap(entry => {
    if (!entry.isFile() || (!all && !/\.(?:cjs|js|mjs|ts|tsx)$/.test(entry.name))) return [];
    return [resolve(entry.parentPath, entry.name)];
  });
}

function checkExpose(expose, origin) {
  assert.notEqual(expose.path, "./cluster", `${origin} exposes the quarantined cluster runtime`);
  assert.notEqual(expose.path, "./memory", `${origin} exposes host-to-host region lending`);
  if (expose.file) assert.ok(!inLab(resolve(root, expose.file)), `${origin} exposes ${expose.path} from ${expose.file}`);
}

test("public code never imports from the lab", () => {
  const offenders = [];
  for (const directory of ["federation", "scripts", "demos", "packages"]) {
    for (const file of sourceFiles(resolve(root, directory))) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g)) {
        const specifier = match[1].replace(/\?.*$/, "");
        if (!specifier.startsWith(".") && !specifier.startsWith("/")) continue;
        const target = specifier.startsWith("/") ? specifier : resolve(dirname(file), specifier);
        if (inLab(target)) offenders.push(`${file.slice(root.length)} imports ${specifier}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test("public kernel builds name no lab flavour or lab patch", () => {
  const labFlavour = /--(?:fabric-group|numa|numa-locality|numa-residency|numa-residency-memory64|numa-memory64)(?:\s|["'|)])/;
  for (const file of ["scripts/build-kernel.sh", "scripts/build-kernel-common.sh"]) {
    const path = resolve(root, file);
    const source = existsSync(path) ? readFileSync(path, "utf8") : "";
    assert.doesNotMatch(source, labFlavour, `${file} names a distributed-only kernel flavour`);
    assert.doesNotMatch(source, /lab\/kernel\/experiments/, `${file} applies a lab kernel patch`);
  }
});

test("public support directories name no machine model", () => {
  for (const directory of ["federation", "scripts", "packages"]) {
    for (const file of sourceFiles(resolve(root, directory), true)) {
      assert.doesNotMatch(readFileSync(file, "utf8"), /spark|gx10|dgx/i, file.slice(root.length));
    }
  }
});

test("public builds expose no cluster, memory or lab module", () => {
  const source = readFileSync(resolve(root, "rsbuild.config.mjs"), "utf8");
  const publicConfig = source.slice(0, source.indexOf("    lab: {"));
  assert.notEqual(publicConfig.length, source.length, "the rsbuild config needs a separate lab environment");
  for (const match of publicConfig.matchAll(/["'](\.\/[^"']+)["']\s*:\s*["']([^"']+)["']/g)) {
    checkExpose({ path: match[1], file: match[2] }, "rsbuild.config.mjs");
  }
  for (const remote of ["node", "web"]) {
    const stats = resolve(root, "dist", remote, "mf-stats.json");
    if (!existsSync(stats)) continue;
    const built = JSON.parse(readFileSync(stats, "utf8"));
    for (const expose of built.exposes) checkExpose(expose, stats.slice(root.length));
  }
});
