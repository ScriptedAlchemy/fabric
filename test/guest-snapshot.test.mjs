import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { packPackages } from "../scripts/pack.mjs";
import { root } from "../scripts/package-scope.mjs";

// The machine expose has a platform alias; its snapshot codec must be the same
// one as the standalone guest API, without needing a kernel or a remote build.
function checkEntries(cwd, entry, machine) {
  execFileSync(process.execPath, ["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { registerHooks } from "node:module";
    const hooks = registerHooks({ resolve(specifier, context, next) {
      if (specifier === "#unkernel-fabric") {
        const extension = context.parentURL.endsWith(".ts") ? ".ts" : ".js";
        return next(new URL("./node" + extension, context.parentURL).href, context);
      }
      return next(specifier, context);
    } });
    try {
      const guest = await import(${JSON.stringify(entry)});
      const machine = await import(${JSON.stringify(machine)});
      assert.equal(guest.encodeSnapshot, machine.encodeSnapshot);
      assert.equal(guest.decodeSnapshot, machine.decodeSnapshot);
      const memory = new Uint8Array(65536);
      memory[0] = 42;
      const snapshot = { version: 1, fingerprint: "codec-consumption", memory64: false,
        memory, monotonicMs: 0, consoleSize: 0, input: new Uint8Array([1, 2]), disks: [], devices: {} };
      for (const codec of [guest, machine]) {
        const encoded = codec.encodeSnapshot(snapshot);
        const decoded = codec.decodeSnapshot(encoded);
        assert.deepEqual(decoded.memory, memory);
        assert.deepEqual(decoded.input, snapshot.input);
        assert.throws(() => codec.decodeSnapshot(encoded.subarray(0, encoded.length - 1)),
          /snapshot memory chunks are incomplete/);
      }
    } finally { hooks.deregister(); }
  `], { cwd, stdio: "pipe" });
}

test("checkout guest and machine exports share the validated snapshot codec", () => {
  checkEntries(root, new URL("../packages/guest/src/index.ts", import.meta.url).href,
    new URL("../packages/guest/src/machine.ts", import.meta.url).href);
});

const needsBuild = ["contract/dist/src/index.js", "guest/dist/src/index.js", "guest/dist/src/index.d.ts", "guest/dist/vendor/snapshot.mjs"]
  .some(file => !existsSync(join(root, "packages", file))) && "needs compiled packages: run npm run typecheck and npm run build:packages";

test("compiled guest and machine exports share the validated snapshot codec", { skip: needsBuild }, () => {
  checkEntries(root, pathToFileURL(join(root, "packages/guest/dist/src/index.js")).href,
    pathToFileURL(join(root, "packages/guest/dist/src/machine.js")).href);
});

test("the packed guest ships and uses the validated snapshot codec", { skip: needsBuild }, t => {
  const directory = mkdtempSync(join(tmpdir(), "fabric-guest-snapshot-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const tarballs = packPackages(join(directory, "out"), { packages: ["guest"] });
  const guest = tarballs.find(({ name }) => name === "@fabric/guest");
  for (const file of ["dist/vendor/snapshot.mjs", "dist/vendor/snapshot.d.mts"]) {
    assert.ok(guest.files.some(entry => entry.path === file), file);
  }
  const modules = join(directory, "node_modules");
  for (const { name, path, manifest } of tarballs) {
    const target = join(modules, name);
    mkdirSync(target, { recursive: true });
    execFileSync("tar", ["-xzf", path, "-C", target, "--strip-components=1"]);
    const bundled = new Set(manifest.bundleDependencies);
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (dependency.startsWith("@fabric/") || bundled.has(dependency)) continue;
      const link = join(modules, dependency);
      if (existsSync(link)) continue;
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(join(root, "node_modules", dependency), link);
    }
  }
  checkEntries(directory, "@fabric/guest", "@fabric/guest/machine");
});
