import "./private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { nativeJobProtocol } from "@fabric/guest/native-job";
import { stageNativePackage } from "../scripts/native-assets.mjs";
import { helperSourceDigest } from "../scripts/native-image-check.mjs";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import AdmZip from "adm-zip";
import { bundle } from "../third_party/unkernel/kernel/tools/bundle.mjs";
import { checkPackagePaths, copyCompiled, publishedManifest } from "../scripts/pack.mjs";
import { nativePlatforms, published, publishedNames, root, selectedPackages } from "../scripts/package-scope.mjs";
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
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "fabric-pack-source-"));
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

const sha = "abcdef0123456789abcdef0123456789abcdef01";
const workspace = name => JSON.parse(readFileSync(join(root, "packages", name, "package.json"), "utf8"));

test("local and hosted preview dependencies all resolve at their own origin and revision", () => {
  const repository = "local/fabric";
  for (const name of published) {
    const source = workspace(name);
    const original = structuredClone(source);
    for (const origin of ["http://127.0.0.1:46111", undefined]) {
      const manifest = publishedManifest(source, [], { preview: { origin, repository, sha } });
      assert.equal(manifest.version, "0.0.0-preview." + sha);
      assert.equal(manifest.private, origin ? true : undefined);
      for (const [dependency, spec] of Object.entries(source.dependencies ?? {})) {
        const expected = dependency.startsWith("@fabric/")
          ? `${origin ?? "https://pkg.pr.new"}/${repository}/${dependency}@${sha}` : spec;
        assert.equal(manifest.dependencies[dependency], expected);
      }
    }
    assert.deepEqual(source, original);
    assert.deepEqual(publishedManifest(source).dependencies, original.dependencies);
  }
});

test("a preview CLI names every platform package at its own revision and a local pack names none", () => {
  const platforms = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];
  assert.deepEqual(Object.keys(nativePlatforms), platforms);
  assert.equal(publishedNames.length, 12);
  const preview = { repository: "local/fabric", sha };
  assert.deepEqual(publishedManifest(workspace("cli"), [], { preview }).optionalDependencies, Object.fromEntries(platforms.map(key =>
    [`@fabric/native-${key}`, `https://pkg.pr.new/local/fabric/@fabric/native-${key}@${sha}`])));
  assert.equal(publishedManifest(workspace("cli")).optionalDependencies, undefined);
  for (const name of published.filter(name => name !== "cli")) {
    assert.equal(publishedManifest(workspace(name), [], { preview }).optionalDependencies, undefined, name);
  }
});

test("packing rejects invalid preview locations", () => {
  const source = workspace("cli");
  const preview = { repository: "local/fabric", sha };
  const pack = options => publishedManifest(source, [], options);
  assert.throws(() => pack({ preview: { ...preview, sha: "abc" } }), /full commit SHA/);
  assert.throws(() => pack({ preview: { ...preview, repository: "local/.." } }), /owner\/repository/);
  for (const origin of ["https://example.com", "http://0.0.0.0:8080", "http://127.0.0.1:65536", "http://127.0.0.1:80/path"]) {
    assert.throws(() => pack({ preview: { ...preview, origin } }), /loopback/);
  }
});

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

test("packing rejects machine paths and private endpoints even in native binaries", t => {
  const { directory: stage } = fixture(t);
  const file = join(stage, "helper");
  for (const value of [root, root.replace(/[^a-zA-Z0-9_$]/g, "_") + "plugin_ts__rspack_import_1", "/Users/operator/src", "/home/operator", "/Volumes/work/src",
    "/VOLUMES/work", "fd7a:1234:abcd::9", "fc00::12", "peer.example.ts.net", "192.168.42.7", "192.168.0.1", "172.20.1.3", "10.21.4.1", "10.0.0.1", "100.99.2.3"]) {
    writeFileSync(file, Buffer.from(`\0${value}\0`));
    assert.throws(() => checkPackagePaths(stage), /Machine-specific path or network address in helper/);
  }
  writeFileSync(file, "127.0.0.1 10.0.2.15 100.100.100.100 192.0.2.1 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 /users/42");
  checkPackagePaths(stage);
});

test("packing checks compressed kernels and individual ZIP members, including nested content", t => {
  const { directory: stage } = fixture(t);
  const file = join(stage, "artifact");
  const leak = Buffer.from("/home/operator/workspace/".repeat(20));
  function zip(data) {
    const archive = new AdmZip();
    archive.addFile("first.d.ts", Buffer.from("export {};"));
    archive.addFile("second.d.ts", data);
    return archive.toBuffer();
  }
  for (const bytes of [gzipSync(leak), zip(leak), zip(gzipSync(leak))]) {
    assert.ok(!bytes.includes(leak.subarray(0, 14)));
    writeFileSync(file, bytes);
    assert.throws(() => checkPackagePaths(stage), /Machine-specific path or network address in artifact!/);
  }
  const named = new AdmZip();
  named.addFile("private-name.txt", leak);
  writeFileSync(file, named.toBuffer());
  assert.throws(() => checkPackagePaths(stage), { message: "Machine-specific path or network address in artifact!entry-0" });
  writeFileSync(file, Buffer.from([0x1f, 0x8b]));
  assert.throws(() => checkPackagePaths(stage), /Cannot decode package content in artifact/);
  writeFileSync(file, zip(gzipSync("10.0.2.15")));
  checkPackagePaths(stage);
  symlinkSync(file, join(stage, "link"));
  assert.throws(() => checkPackagePaths(stage), /Expected regular package file at link/);
});

test("packing checks boot files embedded in raw and gzipped Wasm kernels", t => {
  const { directory: stage } = fixture(t);
  const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
  const clean = gzipSync("guest");
  const leak = gzipSync("/home/operator/workspace");
  const file = join(stage, "kernel");
  writeFileSync(file, bundle(wasm, clean, { datadisk: clean }).bytes);
  checkPackagePaths(stage);
  writeFileSync(file, bundle(wasm, leak).bytes);
  assert.throws(() => checkPackagePaths(stage), /Machine-specific .*kernel!unkernel.initrd/);
  writeFileSync(file, gzipSync(bundle(wasm, clean, { datadisk: leak }).bytes));
  assert.throws(() => checkPackagePaths(stage), /Machine-specific .*kernel!payload!unkernel.datadisk/);
});

test("platform packages require helpers and images built from the packed sources, intact and for production", t => {
  const { directory } = fixture(t);
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const sourceRoot = join(directory, "checkout"), assets = join(directory, "assets"), buildDir = join(directory, "dist");
  for (const tree of ["native/vm-image", "native/vz", "native/rdma", "native/peer-link", "packages/contract/native"]) {
    cpSync(join(root, tree), join(sourceRoot, tree), { recursive: true });
  }
  mkdirSync(join(sourceRoot, "third_party/unkernel"), { recursive: true });
  writeFileSync(join(sourceRoot, "third_party/unkernel/LICENSE"), "GPL-2.0");
  writeFileSync(join(sourceRoot, "native/vm-image/agent/extra_test.go"), "package main");
  mkdirSync(join(sourceRoot, "native/vm-image/build"));
  writeFileSync(join(sourceRoot, "native/vm-image/build/output"), "output");
  mkdirSync(join(buildDir, "bazel"), { recursive: true });
  const bazel = {};
  for (const key of Object.keys(nativePlatforms)) {
    writeFileSync(join(buildDir, "bazel", key), "bazel " + key);
    bazel[key] = hash("bazel " + key);
  }
  writeFileSync(join(buildDir, "bazel/manifest.json"), JSON.stringify(bazel));
  let count = 0;
  const stage = (key, options = { assets }) => {
    const out = join(directory, `stage-${count++}`);
    mkdirSync(out);
    return { out, manifest: stageNativePackage(out, key, { buildDir, sourceRoot, ...options }) };
  };
  const listed = out => readdirSync(out, { recursive: true }).map(path => path.replaceAll("\\", "/"));

  const local = stage("linux-arm64", {});
  assert.deepEqual(local.manifest, { name: "@fabric/native-linux-arm64", description: local.manifest.description,
    os: ["linux"], cpu: ["arm64"], files: ["bazel"] });
  assert.deepEqual(listed(local.out).sort(), ["bazel", "bazel/linux-arm64", "bazel/manifest.json"]);
  assert.deepEqual(JSON.parse(readFileSync(join(local.out, "bazel/manifest.json"), "utf8")), { "linux-arm64": bazel["linux-arm64"] });
  writeFileSync(join(buildDir, "bazel/darwin-x64"), "changed");
  assert.throws(() => stage("darwin-x64", {}), /Invalid Bazel helper for darwin-x64/);
  writeFileSync(join(buildDir, "bazel/darwin-x64"), "bazel darwin-x64");
  assert.throws(() => stage("linux-riscv64", {}), /Unknown native platform/);

  const helpers = { "unkernel-vz": "unkernel-vz", "fabric-rdma": "fabric-rdma", "fabric-peer-link": "fabric-peer-link.node" };
  const saveHelpers = (key, change = {}) => {
    const native = join(assets, key, "node/native");
    mkdirSync(join(native, key), { recursive: true });
    const records = {};
    for (const name of nativePlatforms[key].helpers) {
      writeFileSync(join(native, key, helpers[name]), "built " + name);
      records[name] = { file: helpers[name], sha256: hash("built " + name), source: helperSourceDigest(sourceRoot, name), ...change[name] };
    }
    writeFileSync(join(native, "manifest.json"), JSON.stringify({ [key]: records }));
  };
  const recipe = join(sourceRoot, "native/vm-image");
  const recorded = {};
  for (const file of readdirSync(recipe, { recursive: true })) {
    if (statSync(join(recipe, file)).isFile() && !file.startsWith("build/")) recorded[file] = hash(readFileSync(join(recipe, file)));
  }
  const defaults = "\x00192.168.0.20\x00192.168.0.254\x00max_leases\x00235\x00";
  const shapes = { arm64: ["arm64", 4096, "Image"], "arm64-64k": ["arm64", 65536, "Image"], x86_64: ["amd64", 4096, "bzImage"] };
  const linux = { kind: "source", name: "linux", version: "7.4.1", url: "https://cdn.kernel.org/pub/linux/kernel/v7.x/linux-7.4.1.tar.xz" };
  const saveImage = (variant, extra = {}) => {
    const image = join(assets, "images", variant), [architecture, pageSize, kernel] = shapes[variant];
    mkdirSync(image, { recursive: true });
    const files = {};
    for (const [name, data] of [[kernel, "kernel " + variant], ["initramfs.cpio.gz", gzipSync(defaults)]]) {
      writeFileSync(join(image, name), data);
      files[name] = { bytes: data.length, sha256: hash(data) };
    }
    writeFileSync(join(image, "manifest.json"), JSON.stringify({ format: 1, architecture, pageSize, agentProtocol: nativeJobProtocol,
      kernel, initramfs: "initramfs.cpio.gz", files, sources: recorded, inputs: [linux], packages: { "busybox-static": "1:1.37.0-6+b9" }, ...extra }));
  };
  for (const key of ["darwin-arm64", "linux-arm64"]) saveHelpers(key);
  for (const variant of Object.keys(shapes)) saveImage(variant);
  assert.throws(() => stage("darwin-x64"), /no NOTICES\.txt/);
  writeFileSync(join(assets, "NOTICES.txt"), "notices");

  const expected = {
    "darwin-arm64": ["LICENSE-GPL-2.0.txt", "NOTICES.txt", "bazel/darwin-arm64", "native-vm/arm64/Image", "native/darwin-arm64/unkernel-vz"],
    "darwin-x64": ["NOTICES.txt", "bazel/darwin-x64"],
    "linux-arm64": ["LICENSE-GPL-2.0.txt", "NOTICES.txt", "bazel/linux-arm64", "native-vm/arm64-64k/Image", "native-vm/arm64/Image",
      "native/linux-arm64/fabric-peer-link.node", "native/linux-arm64/fabric-rdma"],
    "linux-x64": ["LICENSE-GPL-2.0.txt", "NOTICES.txt", "bazel/linux-x64", "native-vm/x86_64/bzImage"],
  };
  const artifact = /^(?:LICENSE|NOTICES)|^bazel\/[a-z]|^native\/[\w-]+\/|\/(?:Image|bzImage)$/;
  for (const [key, files] of Object.entries(expected)) {
    const { out, manifest } = stage(key);
    const [os, cpu] = key.split("-");
    assert.deepEqual([manifest.name, manifest.os, manifest.cpu], [`@fabric/native-${key}`, [os], [cpu]]);
    const all = listed(out);
    assert.deepEqual(all.filter(file => artifact.test(file) && !file.endsWith("manifest.json")).sort(), files, key);
    for (const file of all.filter(file => file.startsWith("native/") && file.split("/").length === 3)) {
      assert.ok(statSync(join(out, file)).mode & 0o100, file);
    }
    const hasImage = nativePlatforms[key].images.length > 0;
    assert.equal(all.includes("source/vm-image/Dockerfile"), hasImage, key);
    const notices = readFileSync(join(out, "NOTICES.txt"), "utf8");
    assert.ok(notices.includes("notices"), key);
    for (const file of ["LICENSE-GPL-2.0.txt", "source/vm-image/LGPL-2.1.txt"]) {
      assert.equal(notices.includes(file), all.includes(file), `${key} notice for ${file}`);
    }
    if (hasImage) {
      assert.ok(notices.includes("Linux " + linux.version), key);
      assert.equal(notices.split(linux.url).length - 1, 1, key);
      assert.ok(notices.includes("busybox-static 1:1.37.0-6+b9"), key);
      assert.ok(notices.includes("https://snapshot.debian.org/package/busybox/1%3A1.37.0-6/"), key);
    } else {
      assert.equal(notices, "notices", key);
    }
    assert.ok(!all.some(file => file.endsWith("_test.go") || /(?:^|\/)build\//.test(file)), key);
    // Every top-level entry is in `files`, or npm would leave it out of the tarball.
    assert.deepEqual(readdirSync(out).sort(), [...manifest.files].sort(), key);
    checkPackagePaths(out);
    if (nativePlatforms[key].images.length) {
      writeFileSync(join(out, "native-vm", nativePlatforms[key].images[0], "initramfs.cpio.gz"), gzipSync(defaults + "192.168.0.20"));
      assert.throws(() => checkPackagePaths(out), /Machine-specific/);
    }
  }

  saveImage("arm64", { inputs: [] });
  assert.throws(() => stage("darwin-arm64"), /arm64.*notice/);
  for (const invalid of [{ localTestOnly: true }, { format: undefined }, { pageSize: 16384 }, { agentProtocol: nativeJobProtocol - 1 }]) {
    saveImage("arm64", invalid);
    assert.throws(() => stage("darwin-arm64"), /production arm64/);
  }
  saveImage("arm64", { sources: { ...recorded, "agent/main.go": hash("old") } });
  assert.throws(() => stage("darwin-arm64"), /agent\/main.go changed/);
  saveImage("arm64");
  saveImage("arm64-64k", { pageSize: 4096 });
  assert.throws(() => stage("linux-arm64"), /describes arm64, expected arm64-64k/);
  saveImage("arm64-64k");
  writeFileSync(join(assets, "images/x86_64/bzImage"), "changed");
  assert.throws(() => stage("linux-x64"), /Invalid guest artifact x86_64\/bzImage/);
  rmSync(join(assets, "images/x86_64"), { recursive: true });
  assert.throws(() => stage("linux-x64"), /production x86_64/);

  for (const [key, name] of [["darwin-arm64", "unkernel-vz"], ["linux-arm64", "fabric-rdma"], ["linux-arm64", "fabric-peer-link"]]) {
    saveHelpers(key, { [name]: { source: undefined } });
    assert.throws(() => stage(key), new RegExp(`${name} was built from other sources than native/`));
    saveHelpers(key, { [name]: { sha256: hash("other") } });
    assert.throws(() => stage(key), new RegExp(`Invalid ${name} for ${key}`));
    saveHelpers(key);
  }
  writeFileSync(join(sourceRoot, "native/vz/network/extra_test.go"), "package main");
  stage("darwin-arm64");
  writeFileSync(join(sourceRoot, "native/vz/unkernel-vz.swift"), "// changed launcher");
  assert.throws(() => stage("darwin-arm64"), /built from other sources than native\/vz/);
  writeFileSync(join(sourceRoot, "packages/contract/native/peer-frame.h"), "// changed layout");
  assert.throws(() => stage("linux-arm64"), /fabric-peer-link was built from other sources than native\/peer-link, native\/rdma, packages\/contract\/native/);
  writeFileSync(join(assets, "linux-arm64/node/native/manifest.json"), JSON.stringify({ "linux-arm64": {} }));
  assert.throws(() => stage("linux-arm64"), /Missing fabric-rdma for linux-arm64/);
});
