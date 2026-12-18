// Pack the published workspace packages into tarballs that run under node_modules.
//
// The checkout runs every package from its TypeScript source, and Node strips
// types only outside node_modules. So each tarball is staged from the compiled
// dist/src of `npm run build`, with its exports rewritten to JavaScript.
// @fabric/cli also carries its command bundle, the native setup tree in setup/,
// the Node remote and its Wasm kernels from dist/node in remote/node, and the
// browser page and web remote in remote/client and remote/web. The workspace
// package.json files stay private, so `npm publish` from a workspace directory
// refuses to run.
//
//   node scripts/pack.mjs [out directory] [--packages application,client]
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { isIPv6 } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import AdmZip from "adm-zip";
import { federationDirectory } from "./federation-inputs.mjs";

import { root, published, selectedPackages } from "./package-scope.mjs";

const source = /^\.\/src\/(.*)\.ts$/;

function compiled(target) {
  if (typeof target === "string") {
    const match = source.exec(target);
    if (!match) throw new Error(`Export ${target} is not a ./src/*.ts module`);
    return `./dist/src/${match[1]}.js`;
  }
  if (target === null) return null;
  return Object.fromEntries(Object.entries(target).map(([condition, file]) =>
    [condition, condition === "types" ? file : compiled(file)]));
}

function distribution({ experimental, preview }) {
  if (experimental !== undefined) {
    if (preview !== undefined) throw new Error("Choose either an experimental release or a preview.");
    if (typeof experimental !== "string" || !/^0\.0\.0-(?:experimental|rc)\.[0-9]{8}T[0-9]{6}Z\.g[0-9a-f]{12}$/.test(experimental)) {
      throw new Error("Expected an experimental or RC build version with UTC timestamp and commit.");
    }
    return {
      version: experimental, private: true,
      dependency: name => `file:./fabric-${name.slice("@fabric/".length)}-${experimental}.tgz`,
    };
  }
  if (preview === undefined) return;
  const { repository, sha, origin = "https://pkg.pr.new" } = preview;
  const local = origin !== "https://pkg.pr.new";
  if (local && (!/^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(origin) || !URL.canParse(origin))) {
    throw new Error("Local preview tests need a loopback origin");
  }
  if (!/^[\w-]+\/[\w.-]+$/.test(repository) || /\/\.{1,2}$/.test(repository) || !/^[a-f0-9]{40}$/.test(sha)) {
    throw new Error("Preview packages require a GitHub owner/repository and full commit SHA");
  }
  return {
    version: `0.0.0-preview.${sha}`, private: local,
    dependency: name => `${origin}/${repository}/${name}@${sha}`,
  };
}

/** The package.json a tarball ships: compiled entry points, no workspace-only fields. */
export function publishedManifest(manifest, extraFiles = [], options = {}) {
  const release = distribution(options);
  const { private: _private, publishConfig: _publish, scripts: _scripts, devDependencies: _dev, files: _files, ...rest } = manifest;
  if (release) {
    rest.version = release.version;
    if (rest.dependencies) {
      rest.dependencies = Object.fromEntries(Object.entries(rest.dependencies).map(([name, spec]) =>
        [name, name.startsWith("@fabric/") ? release.dependency(name) : spec]));
    }
  }
  return {
    ...rest,
    ...(manifest.exports && { exports: Object.fromEntries(Object.entries(manifest.exports).map(([path, target]) => [path, compiled(target)])) }),
    files: ["dist/src", ...extraFiles],
    ...(release?.private ? { private: true } : { publishConfig: { access: "public" } }),
  };
}

// Incremental TypeScript builds retain output for deleted source files. Stage
// only current source modules, including nested ones, so a wildcard export
// cannot revive a removed API. Source maps refer to unshipped source files.
export function copyCompiled(sourceDirectory, from, to) {
  for (const entry of readdirSync(sourceDirectory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      copyCompiled(join(sourceDirectory, entry.name), join(from, entry.name), join(to, entry.name));
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts")) continue;
    for (const extension of [".js", ".d.ts"]) {
      const name = entry.name.replace(/\.ts$/, extension);
      const path = join(from, name);
      requireFile(path, "Run npm run build first.");
      mkdirSync(to, { recursive: true });
      const text = readFileSync(path, "utf8").replace(/\n\/\/# sourceMappingURL=\S+\s*$/, "\n");
      writeFileSync(join(to, name), text);
    }
  }
}

// Fabric boots only the kernels it builds, so the guest bundles the unkernel
// SDK's JavaScript without the stock kernel, GL renderer and CLI that the npm
// package carries. Each dropped file is loaded lazily by URL, never imported.
const unusedUnkernel = /^dist\/(?:[^/]+\.wasm|virgl\.mjs|cli\.mjs|cli\.d\.mts)$/;

function bundleUnkernel(stage) {
  const from = join(root, "node_modules/unkernel");
  const to = join(stage, "node_modules/unkernel");
  cpSync(from, to, { recursive: true, filter: path => !unusedUnkernel.test(relative(from, path)) });
  const { bin: _bin, exports, ...manifest } = JSON.parse(readFileSync(join(from, "package.json"), "utf8"));
  manifest.exports = Object.fromEntries(Object.entries(exports).filter(([, target]) => typeof target !== "string" || existsSync(join(to, target))));
  writeFileSync(join(to, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
}

function requireFile(path, action) {
  if (!existsSync(path)) throw new Error(`Missing ${relative(root, path)}. ${action}`);
}

// The installed CLI builds native guests without a source checkout. Ship every
// input the image recipe, its freshness check and the host helper build read.
const nativeSetupScripts = [
  "build-native-vm-image.sh",
  "build-native-vm-images.mjs",
  "build-native.mjs",
  "native-image-check.mjs",
  "build-span.mjs",
  "federation-inputs.mjs",
];
const nativeSetupTrees = ["native/vm-image", "native/vz", "native/rdma", "native/peer-link", "native/span"];
// Test sources and local build outputs are not inputs to a native build.
const unusedNativeSetup = [
  /(?:^|\/)(?:build|test|tests|testdata)(?:\/|$)/,
  /_test\.go$/,
  /\.(?:bin|o|obj|node)$/,
];

function isNativeSetupInput(path) {
  return !unusedNativeSetup.some(pattern => pattern.test(path));
}

/** Stage the native build scripts and source trees under `stage/setup`. */
export function stageNativeSetup(stage, sourceRoot = root) {
  for (const script of nativeSetupScripts) {
    const from = join(sourceRoot, "scripts", script);
    requireFile(from, "The checkout is missing a native setup script.");
    const to = join(stage, "setup/scripts", script);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to);
  }
  for (const tree of nativeSetupTrees) {
    const from = join(sourceRoot, tree);
    requireFile(from, "The checkout is missing a native setup tree.");
    cpSync(from, join(stage, "setup", tree), {
      recursive: true,
      filter: path => isNativeSetupInput(relative(from, path).replaceAll("\\", "/")),
    });
  }
}

const guestAddresses = new Set([
  "10.0.2.0", "10.0.2.2", "10.0.2.3", "10.0.2.15",
  "100.64.0.0", "100.64.0.1", "100.100.100.100",
]);
const privateAddress = /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}\b/g;
const checkoutIdentifier = root.replace(/[^a-zA-Z0-9_$]/g, "_");
const machinePath = /\/(?:Users|(?i:Volumes)|home)\/[\w.-]+/g;
const tailnet = /\b[\w-]+\.ts\.net\b/i;
const uniqueLocal = /\bf[cd][\da-f]{2}:[\da-f:]+/gi;

function decode(path, read) {
  try { return read(); }
  catch { throw new Error(`Cannot decode package content in ${path}`); }
}

function checkPayload(path, bytes, depth = 0, filename = path) {
  const text = filename + "\n" + bytes.toString("latin1");
  const guestDocs = path === "node_modules/unkernel/README.md";
  if (text.includes(root) || text.includes(checkoutIdentifier) || tailnet.test(text) ||
      text.matchAll(machinePath).some(([home]) => !guestDocs || home !== "/home/user") ||
      text.matchAll(privateAddress).some(([ip]) => !guestAddresses.has(ip)) ||
      text.matchAll(uniqueLocal).some(([ip]) => isIPv6(ip))) {
    throw new Error(`Machine-specific path or network address in ${path}`);
  }

  // Scan archive metadata above and each decoded member separately below.
  const magic = bytes.subarray(0, 4).toString("latin1");
  const gzip = /\.(?:tgz|gz)$/i.test(filename) || magic.startsWith("\x1f\x8b");
  const zip = /\.zip$/i.test(filename) || magic === "PK\x03\x04";
  const wasm = magic === "\0asm";
  if (!gzip && !zip && !wasm) return;
  if (depth >= 4) throw new Error(`Too many nested archives in ${path}`);
  if (wasm) {
    // The kernel bundler embeds compressed boot files in custom sections.
    const module = decode(path, () => new WebAssembly.Module(bytes));
    for (const name of ["unkernel.initrd", "unkernel.datadisk"]) {
      for (const section of WebAssembly.Module.customSections(module, name)) {
        checkPayload(path + "!" + name, Buffer.from(section), depth + 1);
      }
    }
  } else if (gzip) {
    checkPayload(path + "!payload", decode(path, () => gunzipSync(bytes)), depth + 1);
  } else {
    const entries = decode(path, () => new AdmZip(bytes).getEntries());
    for (const [index, entry] of entries.entries()) {
      if (entry.isDirectory) continue;
      // Scan member names without copying potentially private names into CI logs.
      const member = path + "!entry-" + index;
      checkPayload(member, decode(member, () => entry.getData()), depth + 1, entry.entryName);
    }
  }
}

export function checkPackagePaths(stage) {
  for (const entry of readdirSync(stage, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const file = join(entry.parentPath, entry.name);
    const path = relative(stage, file);
    if (!entry.isFile()) throw new Error(`Expected regular package file at ${path}`);
    checkPayload(path, readFileSync(file));
  }
}

/**
 * Stage and pack every published package into `out`.
 * Returns one entry per tarball: name, path, packed size, and each file with its size.
 */
export function packPackages(out, { buildDir = federationDirectory, packages: requested = published, preview, experimental } = {}) {
  const packages = selectedPackages(requested);
  const plans = packages.map(name => {
    const directory = join(root, "packages", name);
    const source = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    return { name, directory, manifest: publishedManifest(source, [], { experimental, preview }) };
  });
  const cliBundle = "dist/cli/main.mjs";
  if (packages.includes("cli")) {
    requireFile(join(root, "packages/cli", cliBundle), "Run npm run build first.");
    for (const file of ["node/mf-manifest.json", "web/mf-manifest.json", "client/index.html", "span/linux-arm64/fabric-span", "span/linux-arm64/mix-work", "span/linux-arm64/span-stub", "span/linux-arm64/span-start", "span/manifest.json", "bazel/manifest.json", "bazel/darwin-arm64", "bazel/darwin-x64", "bazel/linux-arm64", "bazel/linux-x64"]) requireFile(join(buildDir, file), "Run npm run build first.");
  }
  mkdirSync(out, { recursive: true });
  const staging = mkdtempSync(join(tmpdir(), "fabric-pack-"));
  try {
    return plans.map(({ name, directory, manifest }) => {
      const compiledDir = join(directory, "dist/src");
      const stage = join(staging, name);
      copyCompiled(join(directory, "src"), compiledDir, join(stage, "dist/src"));
      if (name === "guest") {
        mkdirSync(join(stage, "dist/vendor"), { recursive: true });
        for (const entry of ["9p", "snapshot"]) {
          for (const extension of ["mjs", "d.mts"]) {
            const file = `dist/vendor/${entry}.${extension}`;
            requireFile(join(directory, file), "Run npm run build first.");
            cpSync(join(directory, file), join(stage, file));
            manifest.files.push(file);
          }
        }
      }
      if (name === "cli") {
        mkdirSync(join(stage, "dist/cli"), { recursive: true });
        cpSync(join(directory, cliBundle), join(stage, cliBundle));
        cpSync(join(directory, "install.sh"), join(stage, "install.sh"));
        manifest.files.push(cliBundle, "install.sh");
        stageNativeSetup(stage);
        manifest.files.push("setup");
        // The native helper is built per host and not shipped; see RELEASING.md.
        cpSync(join(buildDir, "node"), join(stage, "remote/node"), {
          recursive: true,
          filter: path => relative(join(buildDir, "node"), path) !== "native",
        });
        cpSync(join(buildDir, "bazel"), join(stage, "remote/bazel"), { recursive: true });
        cpSync(join(buildDir, "span"), join(stage, "remote/span"), { recursive: true });
        // The kernels' licences and source pointer travel with them.
        for (const notice of ["LICENSE", "LICENSE-MIT", "THIRD-PARTY.md"]) {
          cpSync(join(root, "third_party/unkernel", notice), join(stage, "remote/node", notice));
        }
        // fabric open serves the browser page and web remote. Their kernels are the
        // Node remote's files byte for byte, so they ship once, in remote/node.
        const kernels = join(buildDir, "node");
        cpSync(join(buildDir, "client"), join(stage, "remote/client"), { recursive: true });
        cpSync(join(buildDir, "web"), join(stage, "remote/web"), {
          recursive: true,
          filter: path => {
            const shared = join(kernels, relative(join(buildDir, "web"), path));
            return !/\.wasm(?:\.gz)?$/.test(path) || !existsSync(shared) || !readFileSync(path).equals(readFileSync(shared));
          },
        });
        // The Rsbuild Node remote is CommonJS; the CLI package is an ES module package.
        writeFileSync(join(stage, "remote/package.json"), JSON.stringify({ type: "commonjs" }) + "\n");
        manifest.files.push("remote");
      }
      if (manifest.dependencies?.unkernel) {
        bundleUnkernel(stage);
        manifest.bundleDependencies = ["unkernel"];
      }
      writeFileSync(join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
      checkPackagePaths(stage);
      const [result] = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", resolve(out)], {
        // npm packs bundled dependencies only when it runs inside the package.
        cwd: stage, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
      }));
      return {
        name: result.name,
        path: resolve(out, result.filename),
        size: result.size,
        unpackedSize: result.unpackedSize,
        files: result.files.map(({ path, size }) => ({ path, size })),
        manifest,
      };
    });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const out = resolve(args[0] && !args[0].startsWith("--") ? args.shift() : join(root, "release"));
  let packages;
  let preview;
  if (args.length === 1 && args[0] === "--preview") {
    preview = { repository: process.env.GITHUB_REPOSITORY, sha: process.env.GITHUB_SHA };
  } else if (args.length) {
    if (args.length !== 2 || args[0] !== "--packages" || !args[1]) throw new TypeError("Usage: node scripts/pack.mjs [out directory] [--packages application,client | --preview]");
    packages = args[1].split(",");
  }
  for (const tarball of packPackages(out, { packages, preview })) console.log(`${relative(process.cwd(), tarball.path)} ${tarball.size} bytes, ${tarball.files.length} files`);
}
