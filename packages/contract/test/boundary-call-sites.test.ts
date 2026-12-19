import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "../../..");
const packages = path.join(root, "packages");
const decoder = path.join(packages, "contract/src/validation.ts");
const parsers = path.join(packages, "contract/src");

function files(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "dist" || entry.name === "node_modules") continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...files(full));
    else if (/\.(?:[cm]?[jt]s|tsx)$/.test(entry.name)) found.push(full);
  }
  return found;
}

function contractTypes(): readonly string[] {
  const index = readFileSync(path.join(parsers, "index.ts"), "utf8");
  const names = new Set<string>();
  for (const block of index.matchAll(/export type \{([^}]+)\}/g)) {
    for (const part of block[1]!.split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (name !== undefined && name.length > 0) names.add(name);
    }
  }
  return [...names];
}

test("call-site class: JSON.parse and contract casts stay inside the decoder", () => {
  const parseCall = ["JSON", "parse"].join(".");
  const types = contractTypes();
  const violations: string[] = [];
  for (const file of files(packages)) {
    const source = readFileSync(file, "utf8");
    // The wire helpers inspect JavaScript values and do not consume a Fabric document.
    if (!file.startsWith(path.join(packages, "contract") + path.sep) &&
        !/@fabric\/contract(?!\/wire["'])/.test(source) && !/contract\/(?:src|dist)\//.test(source)) continue;
    const relative = path.relative(root, file);
    if (source.includes(`${parseCall}(`) && path.resolve(file) !== decoder) {
      violations.push(`${relative} calls ${parseCall}`);
    }
    if (file.startsWith(`${parsers}${path.sep}`)) continue;
    for (const name of types) {
      if (new RegExp(String.raw`\bas\s+${name}\b`).test(source)) {
        violations.push(`${relative} casts to ${name}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});
