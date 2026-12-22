import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { findPackageRoot, mainModule } from "../src/build-dir.ts";

async function manifest(directory, body) {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "package.json"), JSON.stringify(body));
}

test("the CLI package root is found from its sources, a checkout's remote and an installed remote", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "fabric-build-dir-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  // A checkout: the root package.json names the workspace, and the Node remote is bundled into dist/node.
  const checkout = join(root, "checkout");
  await manifest(checkout, { name: "workspace" });
  await manifest(join(checkout, "packages/cli"), { name: "@fabric/cli" });
  await mkdir(join(checkout, "packages/cli/src"), { recursive: true });
  await mkdir(join(checkout, "dist/node"), { recursive: true });
  assert.equal(findPackageRoot(join(checkout, "packages/cli/src")), join(checkout, "packages/cli"));
  assert.equal(findPackageRoot(join(checkout, "dist/node")), join(checkout, "packages/cli"));

  // An installed CLI: remote/package.json only sets the module type, and the CLI's own manifest is above it.
  const installed = join(root, "node_modules/@fabric/cli");
  await manifest(installed, { name: "@fabric/cli" });
  await manifest(join(installed, "remote"), { type: "commonjs" });
  await mkdir(join(installed, "remote/node"), { recursive: true });
  await mkdir(join(installed, "dist/src"), { recursive: true });
  assert.equal(findPackageRoot(join(installed, "remote/node")), installed);
  assert.equal(findPackageRoot(join(installed, "dist/src")), installed);

  // A remote built into its own directory has no CLI above it and keeps the nearest manifest. The container runner
  // keeps temporary files inside the checkout, where the checkout's CLI is above them.
  const checkoutRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
  if (!root.startsWith(await realpath(checkoutRoot) + "/")) {
    const separate = join(root, "separate");
    await manifest(separate, { name: "build" });
    await mkdir(join(separate, "node"), { recursive: true });
    assert.equal(findPackageRoot(join(separate, "node")), separate);
  }
});

test("the checkout's own CLI paths point into packages/cli", () => {
  const cli = join(dirname(fileURLToPath(import.meta.url)), "..");
  assert.equal(mainModule, join(cli, "dist/cli/main.mjs"));
  // readLocalRoot forks this reader from the CLI's build output.
  if (existsSync(mainModule)) assert.ok(existsSync(join(dirname(mainModule), "../src/root-reader.js")));
});
