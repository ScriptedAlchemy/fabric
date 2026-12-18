import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import AdmZip from "adm-zip";
import { bundle } from "../third_party/unkernel/kernel/tools/bundle.mjs";
import { checkPackagePaths, copyCompiled, publishedManifest, stageNativeSetup } from "../scripts/pack.mjs";
import { published, root, selectedPackages } from "../scripts/package-scope.mjs";
import { buildArguments } from "../scripts/build-packages.mjs";
import { createPrerelease } from "../scripts/github-release.mjs";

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
const timestamp = "20261215T012345Z";
const experimental = `0.0.0-experimental.${timestamp}.g${sha.slice(0, 12)}`;
const workspace = name => JSON.parse(readFileSync(join(root, "packages", name, "package.json"), "utf8"));

test("npm installs all eight private packages from the CLI tarball and replays the lockfile offline", t => {
  const { directory, stage, write } = fixture(t);
  const assets = join(directory, "packages");
  mkdirSync(assets);
  // Use the real workspace graph without requiring a build or a registry for third-party dependencies.
  for (const name of published) {
    const source = workspace(name);
    const manifest = publishedManifest(source, [], { experimental });
    assert.equal(manifest.version, experimental);
    assert.equal(manifest.private, true);
    assert.equal(manifest.publishConfig, undefined);
    for (const [dependency, spec] of Object.entries(source.dependencies ?? {})) {
      if (dependency.startsWith("@fabric/")) {
        assert.equal(manifest.dependencies[dependency], `file:./fabric-${dependency.split("/")[1]}-${experimental}.tgz`);
      } else {
        assert.equal(manifest.dependencies[dependency], spec);
        delete manifest.dependencies[dependency];
      }
    }
    assert.deepEqual(source, workspace(name));
    write(join(stage, name, "package.json"), JSON.stringify(manifest));
  }
  const npm = (command, ...args) => execFileSync("npm", [
    command, "--prefix", directory, "--cache", mkdtempSync(join(directory, "npm-cache-")),
    "--offline", "--ignore-scripts", "--no-audit", "--no-fund", ...args,
  ], { cwd: directory, encoding: "utf8", stdio: "pipe" });
  npm("pack", "--pack-destination", assets, ...published.map(name => join(stage, name)));
  npm("install", "--save", "--package-lock", `./packages/fabric-cli-${experimental}.tgz`);
  const lock = JSON.parse(readFileSync(join(directory, "package-lock.json")));
  assert.deepEqual(Object.keys(lock.packages[""].dependencies), ["@fabric/cli"]);
  assert.equal(published.length, 8);
  for (const name of published) {
    const entry = lock.packages[`node_modules/@fabric/${name}`];
    assert.ok(entry, `Missing @fabric/${name} in the lockfile`);
    assert.equal(entry.resolved, `file:packages/fabric-${name}-${experimental}.tgz`);
    assert.equal(entry.version, experimental);
  }
  npm("ci");
  for (const name of published) {
    const pkg = JSON.parse(readFileSync(join(directory, "node_modules/@fabric", name, "package.json")));
    assert.equal(pkg.name, "@fabric/" + name);
    assert.equal(pkg.version, experimental);
    assert.equal(pkg.private, true);
  }
  const missing = `fabric-contract-${experimental}.tgz`;
  rmSync(join(assets, missing));
  assert.throws(() => npm("ci"), error => error.stderr.includes(missing));
});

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

test("release packing rejects conflicting versions and invalid preview locations", () => {
  const source = workspace("cli");
  const preview = { repository: "local/fabric", sha };
  const pack = options => publishedManifest(source, [], options);
  assert.throws(() => pack({ experimental, preview }), /either/);
  assert.throws(() => pack({ experimental: "0.0.0" }), /experimental or RC build version/);
  assert.throws(() => pack({ preview: { ...preview, sha: "abc" } }), /full commit SHA/);
  assert.throws(() => pack({ preview: { ...preview, repository: "local/.." } }), /owner\/repository/);
  for (const origin of ["https://example.com", "http://0.0.0.0:8080", "http://127.0.0.1:65536", "http://127.0.0.1:80/path"]) {
    assert.throws(() => pack({ preview: { ...preview, origin } }), /loopback/);
  }
});

test("manual releases require a private repository and known base, disclose changes and preserve latest", () => {
  const repository = "ScriptedAlchemy/unkernel-runner-lab";
  const build = { dirty: true, notes: "Local SDK changes", sha, timestamp, version: experimental, tag: "fabric-" + experimental };
  const assets = [`fabric-cli-${experimental}.tgz`, "install.sh", "SHA256SUMS"];
  const creates = [];
  function github(visibility, commit) {
    return (...args) => {
      if (args[0] === "repo") {
        assert.deepEqual(args, ["repo", "view", repository, "--json", "visibility", "--jq", ".visibility"]);
        return visibility;
      }
      if (args[0] === "api") {
        assert.equal(args[1], `repos/${repository}/commits/${sha}`);
        return commit;
      }
      creates.push(args);
    };
  }
  const run = github("PRIVATE", sha);
  assert.throws(() => createPrerelease(run, { ...build, notes: " " }, assets), /--notes/);
  assert.throws(() => createPrerelease(github("PUBLIC", sha), build, assets), /private GitHub/);
  assert.throws(() => createPrerelease(github("PRIVATE", "other"), build, assets), /base commit/);
  assert.deepEqual(creates, []);
  const kernel = "f".repeat(64);
  createPrerelease(run, build, assets, kernel);
  assert.equal(creates.length, 1);
  const [args] = creates;
  assert.deepEqual(args.slice(0, 6), ["release", "create", build.tag, ...assets]);
  assert.equal(args[args.indexOf("--repo") + 1], repository);
  assert.equal(args[args.indexOf("--target") + 1], sha);
  assert.ok(args.includes("--prerelease") && args.includes("--latest=false"));
  const notes = args[args.indexOf("--notes") + 1];
  for (const text of ["uncommitted changes", build.notes, sha, kernel, assets[0], "shasum -a 256 -c SHA256SUMS"]) {
    assert.ok(notes.includes(text), text);
  }
});

test("native setup stages its scripts and source trees without tests or build outputs", t => {
  const { directory } = fixture(t);
  const source = join(directory, "source");
  const stage = join(directory, "stage");
  const write = (path, text = "input\n", options) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, options);
  };
  const scripts = ["build-native-vm-image.sh", "build-native-vm-images.mjs", "build-native.mjs",
    "native-image-check.mjs", "build-span.mjs", "federation-inputs.mjs"];
  for (const script of scripts) write(join(source, "scripts", script), "input\n", script.endsWith(".sh") ? { mode: 0o755 } : undefined);
  for (const tree of ["native/vm-image", "native/vz", "native/rdma", "native/peer-link", "native/span"]) {
    write(join(source, tree, "input.txt"));
  }
  write(join(source, "native/vm-image/agent/agent_test.go"));
  write(join(source, "native/vm-image/build/output"));
  write(join(source, "native/span/test/proof.sh"));
  write(join(source, "native/span/testdata/frames.json"));
  write(join(source, "native/span/shim/stub.bin"));
  write(join(source, "native/rdma/engine.o"));
  write(join(source, "native/peer-link/addon.node"));
  stageNativeSetup(stage, source);
  const files = readdirSync(stage, { recursive: true }).map(path => path.replaceAll("\\", "/"));
  for (const script of scripts) assert.ok(files.includes(`setup/scripts/${script}`), script);
  for (const tree of ["native/vm-image", "native/vz", "native/rdma", "native/peer-link", "native/span"]) {
    assert.ok(files.includes(`setup/${tree}/input.txt`), tree);
  }
  assert.ok(statSync(join(stage, "setup/scripts/build-native-vm-image.sh")).mode & 0o100, "scripts keep executable mode");
  for (const file of ["setup/native/vm-image/agent/agent_test.go", "setup/native/vm-image/build/output",
    "setup/native/span/test/proof.sh", "setup/native/span/testdata/frames.json",
    "setup/native/span/shim/stub.bin", "setup/native/rdma/engine.o", "setup/native/peer-link/addon.node"]) {
    assert.ok(!files.includes(file), file);
  }
  assert.ok(!files.some(file => file.endsWith("_test.go")));
  assert.ok(!files.some(file => /(?:^|\/)build\//.test(file)));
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

test("release packaging accepts RC versions but rejects malformed prerelease versions", () => {
  const source = workspace("cli");
  const pack = version => publishedManifest(source, [], { experimental: version });
  const rc = `0.0.0-rc.${timestamp}.g${sha.slice(0, 12)}`;
  const manifest = pack(rc);
  assert.equal(manifest.version, rc);
  assert.equal(manifest.private, true);
  assert.equal(
    manifest.dependencies["@fabric/contract"],
    `file:./fabric-contract-${rc}.tgz`,
  );
  for (const version of [
    "0.0.0-rc",
    "0.0.0-rc.20261215T012345Z",
    "0.0.0-RC.20261215T012345Z.gabcdef012345",
    "0.0.0-rc.2026-12-15T01:23:45Z.gabcdef012345",
    `0.0.0-rc.${timestamp}.G${sha.slice(0, 12)}`,
    `0.0.0-rc.${timestamp}.g${sha.slice(0, 11)}`,
    "1.0.0-rc.20261215T012345Z.gabcdef012345",
  ]) {
    assert.throws(() => pack(version), /experimental or RC build version with UTC timestamp and commit/, version);
  }
});

test("packing rejects machine paths and private endpoints even in native binaries", t => {
  const { directory: stage } = fixture(t);
  const file = join(stage, "helper");
  for (const value of [root, root.replace(/[^a-zA-Z0-9_$]/g, "_") + "plugin_ts__rspack_import_1", "/Users/operator/src", "/home/operator", "/Volumes/work/src",
    "/VOLUMES/work", "fd7a:1234:abcd::9", "fc00::12", "peer.example.ts.net", "192.168.42.7", "172.20.1.3", "10.21.4.1", "100.99.2.3"]) {
    writeFileSync(file, Buffer.from(`\0${value}\0`));
    assert.throws(() => checkPackagePaths(stage), /Machine-specific path or network address in helper/);
  }
  writeFileSync(file, "127.0.0.1 10.0.2.15 100.100.100.100 192.0.2.1 /users/42");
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
