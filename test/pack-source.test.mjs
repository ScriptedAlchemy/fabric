import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { copyCompiled, publishedManifest } from "../scripts/pack.mjs";
import { root, selectedPackages } from "../scripts/package-scope.mjs";
import { buildArguments } from "../scripts/build-packages.mjs";

test("application packages include their workspace dependencies without a guest or kernel build", () => {
  assert.deepEqual(selectedPackages(["application"]), ["contract", "peer", "client", "application"]);
  assert.deepEqual(selectedPackages(["@fabric/application", "client"]), ["contract", "peer", "client", "application"]);
  assert.throws(() => selectedPackages([]), /at least one/);
  assert.throws(() => selectedPackages(["not-a-package"]), /Unknown Fabric package/);
});

test("the documented application-only builds include every package the packer selects", () => {
  const required = selectedPackages(["application"]).sort();
  for (const file of ["RELEASING.md", "packages/application/README.md"]) {
    const text = readFileSync(join(root, file), "utf8");
    const commands = text.split("\n").filter(line => line.startsWith("npm run build:packages -- "));
    assert.ok(commands.length > 0, `${file} must describe the application package build`);
    for (const command of commands) {
      const args = buildArguments(command.slice("npm run build:packages -- ".length).split(/\s+/));
      const selected = args.filter((_, index) => args[index - 1] === "--lib").sort();
      assert.deepEqual(selected, required, `${file} must build the complete application dependency closure`);
    }
  }
});

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "fabric-pack-source-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, "source");
  const compiled = join(directory, "compiled");
  const stage = join(directory, "stage");
  function write(path, text) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  function module(name, text = "export const value = 42;\n") {
    write(join(source, `${name}.ts`), text);
    write(join(compiled, `${name}.js`), `${text}//# sourceMappingURL=${name}.js.map\n`);
    write(join(compiled, `${name}.d.ts`), `export declare const value: number;\n//# sourceMappingURL=${name}.d.ts.map\n`);
    write(join(compiled, `${name}.js.map`), "{}");
    write(join(compiled, `${name}.d.ts.map`), "{}");
  }
  return { directory, source, compiled, stage, write, module };
}

test("packing a warm build excludes deleted modules, declarations and stale subdirectories", { timeout: 15_000 }, t => {
  const { directory, source, compiled, stage, write, module } = fixture(t);
  module("index");
  module("nested/current");
  module("removed-command");
  module("removed-tree/adapter");
  // Deleting source leaves the prior compiler output in place.
  rmSync(join(source, "removed-command.ts"));
  rmSync(join(source, "removed-tree"), { recursive: true });
  write(join(compiled, "unowned.json"), '{"stale":true}');
  write(join(source, "bundle.d.ts"), "declare const BUILD_FLAG: boolean;\n");
  copyCompiled(source, compiled, join(stage, "dist/src"));
  const manifest = publishedManifest({
    name: "fabric-pack-source-fixture", version: "1.0.0", private: true, type: "module",
    exports: { ".": { types: "./dist/src/index.d.ts", import: "./src/index.ts" },
      "./*": { types: "./dist/src/*.d.ts", import: "./src/*.ts" } },
  });
  write(join(stage, "package.json"), JSON.stringify(manifest));
  const [packed] = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", directory], {
    cwd: stage, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }));
  assert.deepEqual(packed.files.map(file => file.path).sort(), [
    "dist/src/index.d.ts", "dist/src/index.js", "dist/src/nested/current.d.ts", "dist/src/nested/current.js", "package.json",
  ]);
  const installed = join(directory, "node_modules", manifest.name);
  mkdirSync(installed, { recursive: true });
  execFileSync("tar", ["-xzf", join(directory, packed.filename), "-C", installed, "--strip-components=1"]);
  for (const file of ["index.js", "index.d.ts", "nested/current.js", "nested/current.d.ts"]) {
    assert.doesNotMatch(readFileSync(join(installed, "dist/src", file), "utf8"), /sourceMappingURL/);
  }
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    assert.equal((await import('fabric-pack-source-fixture')).value, 42);
    assert.equal((await import('fabric-pack-source-fixture/nested/current')).value, 42);
    for (const path of ['removed-command', 'removed-tree/adapter']) {
      await assert.rejects(import('fabric-pack-source-fixture/' + path), { code: 'ERR_MODULE_NOT_FOUND' });
    }
  `], { cwd: directory, stdio: ["ignore", "pipe", "pipe"] });
});

for (const missing of [".js", ".d.ts"]) {
  test(`packing refuses a current nested module with missing ${missing} output`, t => {
    const { source, compiled, stage, module } = fixture(t);
    module("nested/current");
    rmSync(join(compiled, `nested/current${missing}`));
    assert.throws(() => copyCompiled(source, compiled, stage), error => {
      assert.ok(error.message.includes(`nested/current${missing}`));
      assert.match(error.message, /Run npm run build first/);
      return true;
    });
  });
}
