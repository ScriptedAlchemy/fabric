import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { fingerprintDirectory, fingerprintSpanRuntime } from "../src/fingerprint.ts";

for (const layout of ["source", "packed"] as const) {
  test(`runtime fingerprints include transitive modules and package metadata in the ${layout} layout`, async t => {
    const root = await mkdtemp(join(tmpdir(), "test-span-runtime-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const extension = layout === "source" ? "ts" : "js";
    const runtime = join(root, ...(layout === "source" ? ["src"] : ["dist", "src"]));
    await mkdir(runtime, { recursive: true });
    const manifest = join(root, "package.json");
    const entry = join(runtime, `index.${extension}`);
    const helper = join(runtime, `result-decoder.${extension}`);
    const runner = pathToFileURL(join(root, "runner.mjs"));
    await writeFile(manifest, JSON.stringify({ name: "fixture", type: "module", version: "1" }));
    await writeFile(entry, `export { decode } from "./result-decoder.${extension}";\n`);
    await writeFile(helper, "export const decode = value => value;\n");
    await writeFile(runner, "import 'fixture';\n");
    const entries = { fixture: pathToFileURL(entry).href };
    const before = await fingerprintSpanRuntime(runner, entries);
    await writeFile(helper, "export const decode = value => Math.round(value);\n");
    assert.notEqual(await fingerprintSpanRuntime(runner, entries), before, "a transitive observation change invalidates the build");
    await writeFile(helper, "export const decode = value => value;\n");
    await writeFile(join(runtime, "index.d.ts"), "export declare const decode: unknown;\n");
    await writeFile(join(runtime, "index.js.map"), "a changed source map");
    await utimes(helper, 0, 0);
    assert.equal(await fingerprintSpanRuntime(runner, entries), before, "declarations, maps and timestamps do not execute");
    await writeFile(manifest, JSON.stringify({ name: "fixture", type: "module", version: "2" }));
    assert.notEqual(await fingerprintSpanRuntime(runner, entries), before, "package/dependency metadata belongs to the build");
  });
}

test("input fingerprints keep logical paths, contents and modes without temporary directory names", async t => {
  const roots = await Promise.all(["left", "right"].map(name => mkdtemp(join(tmpdir(), `test-span-tree-${name}-`))));
  t.after(() => Promise.all(roots.map(root => rm(root, { recursive: true, force: true }))));
  for (const root of roots) {
    await mkdir(join(root, "inputs"));
    await writeFile(join(root, "inputs", "program"), "fixture\n", { mode: 0o644 });
  }
  const before = await fingerprintDirectory(roots[0]!);
  assert.equal(await fingerprintDirectory(roots[1]!), before);
  await chmod(join(roots[1]!, "inputs", "program"), 0o755);
  assert.notEqual(await fingerprintDirectory(roots[1]!), before, "executable permission is an input");
  await chmod(join(roots[1]!, "inputs", "program"), 0o644);
  await writeFile(join(roots[1]!, "inputs", "renamed"), await readFile(join(roots[1]!, "inputs", "program")));
  await rm(join(roots[1]!, "inputs", "program"));
  assert.notEqual(await fingerprintDirectory(roots[1]!), before, "the same bytes at another path are different inputs");
});
