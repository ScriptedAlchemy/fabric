import "./private-home.mjs";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

// A fresh clone can run `npm test` without building the libraries or guest assets first, so no package may resolve at runtime to build output.
test("every package export runs from source, not from build output", async () => {
  const root = new URL("../packages/", import.meta.url);
  const problems = [];
  for (const name of await readdir(root)) {
    let manifest;
    try { manifest = JSON.parse(await readFile(new URL(`${name}/package.json`, root), "utf8")); } catch { continue; }
    for (const [path, target] of Object.entries(manifest.exports ?? {})) {
      for (const [condition, file] of Object.entries(typeof target === "string" ? { default: target } : target ?? {})) {
        if (condition !== "types" && typeof file === "string" && /(^|\/)dist\//.test(file)) problems.push(`${name} ${path} ${condition} -> ${file}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});
