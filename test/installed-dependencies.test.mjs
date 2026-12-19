import "./private-home.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkInstalledDependencies } from "../scripts/check-installed-dependencies.mjs";

test("installed package versions must match the lockfile, including nested and optional packages", t => {
  const root = mkdtempSync(join(tmpdir(), "fabric-dependencies-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rootPackage = "node_modules/unkernel";
  const nested = "node_modules/unkernel/node_modules/platform-binding";
  const expected = "0.3.0-261208-e33fa0c";
  const writeJson = (path, value) => writeFileSync(join(root, path), JSON.stringify(value));
  writeJson("package-lock.json", { packages: { [rootPackage]: { version: expected }, [nested]: { version: "1.0.0", optional: true } } });
  mkdirSync(join(root, rootPackage), { recursive: true });
  assert.throws(() => checkInstalledDependencies(root), /node_modules\/unkernel: expected .*missing/);
  writeJson(`${rootPackage}/package.json`, { version: "0.3.0-261130-3ef745b" });
  assert.throws(() => checkInstalledDependencies(root),
    /Run npm ci\.\nnode_modules\/unkernel: expected 0\.3\.0-261208-e33fa0c, installed 0\.3\.0-261130-3ef745b/);
  writeJson(`${rootPackage}/package.json`, { version: expected });
  checkInstalledDependencies(root);
  mkdirSync(join(root, nested), { recursive: true });
  writeJson(`${nested}/package.json`, { version: "0.9.0" });
  assert.throws(() => checkInstalledDependencies(root), /platform-binding: expected 1\.0\.0, installed 0\.9\.0/);
});
