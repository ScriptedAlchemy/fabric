import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { packPackages, root } from "../scripts/pack.mjs";

// Packing needs the compiled packages and the Node remote from npm run build.
const built = existsSync(join(root, "dist/node/mf-manifest.json")) && existsSync(join(root, "packages/cli/dist/src/main.js"));

test("the packed CLI ships JavaScript, and its bin runs from node_modules", { skip: !built && "needs a built checkout: run npm run build", timeout: 120_000 }, t => {
  const directory = mkdtempSync(join(tmpdir(), "fabric-packed-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const tarballs = packPackages(join(directory, "out"));
  const cli = tarballs.find(tarball => tarball.name === "@fabric/cli");
  assert.ok(cli);

  // Node strips types only outside node_modules, so no tarball may need it.
  for (const { name, files } of tarballs) {
    assert.deepEqual(files.map(file => file.path).filter(path => /\.[mc]?ts$/.test(path) && !/\.d\.[mc]?ts$/.test(path)), [], name);
  }
  const paths = new Set(cli.files.map(file => file.path));
  const bin = cli.manifest.bin.fabric.replace(/^\.\//, "");
  assert.equal(bin, "dist/src/main.js");
  assert.ok(paths.has(bin));
  for (const file of ["remote/package.json", "remote/node/mf-manifest.json", "remote/node/remoteEntry.js", "remote/node/unkernel.wasm"]) {
    assert.ok(paths.has(file), file);
  }
  assert.ok(![...paths].some(path => path.startsWith("remote/node/native/")), "the native helper is not shipped");

  // Lay the tarballs out as npm would, with third-party dependencies from this checkout.
  const modules = join(directory, "node_modules");
  for (const { name, path, manifest } of tarballs) {
    const target = join(modules, name);
    mkdirSync(target, { recursive: true });
    execFileSync("tar", ["-xzf", path, "-C", target, "--strip-components=1"]);
    for (const dependency of Object.keys(manifest.dependencies ?? {}).filter(name => !name.startsWith("@fabric/"))) {
      const link = join(modules, dependency);
      if (existsSync(link)) continue;
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(join(root, "node_modules", dependency), link);
    }
  }
  const main = join(modules, "@fabric/cli", bin);
  assert.match(readFileSync(main, "utf8"), /^#!\/usr\/bin\/env node\n/);
  const { UNKERNEL_BUILD_DIR, FABRIC_NATIVE_IMAGE_DIR, ...env } = process.env;
  const call = (...args) => spawnSync(process.execPath, [main, ...args], { cwd: directory, encoding: "utf8", env: { ...env, FABRIC_HOME: join(directory, "home") } });

  const help = call("--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /fabric run/);

  const doctor = call("doctor");
  assert.equal(doctor.status, 0, doctor.stderr + doctor.stdout);
  assert.match(doctor.stdout, /from the installed package at .*node_modules\/@fabric\/cli\n/);
  assert.match(doctor.stdout, /wasm \(emulated\) ready\. Kernel SHA-256 [0-9a-f]{64}\n/);
  assert.match(doctor.stdout, /native-vm needs .*a Linux image, which this package does not ship\./);
});
