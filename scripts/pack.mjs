// Pack the published workspace packages into tarballs that run under node_modules.
//
// The checkout runs every package from its TypeScript source, and Node strips
// types only outside node_modules. So each tarball is staged from the compiled
// dist/src of `npm run build`, with its exports rewritten to JavaScript.
// @fabric/cli also carries its command bundle, the Node remote and its Wasm kernels
// from dist/node in remote/node, and the browser page and web remote in
// remote/client and remote/web. The workspace package.json files stay
// private, so `npm publish` from a workspace directory refuses to run.
//
//   node scripts/pack.mjs [out directory] [--packages application,client]
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../", import.meta.url));
// Dependency order: each package depends only on packages before it.
export const published = ["contract", "guest", "peer", "client", "application", "provider", "bench", "cli"];

/** Include the selected workspaces and their transitive workspace dependencies. */
export function selectedPackages(requested = published) {
  if (!Array.isArray(requested) || requested.length === 0) throw new TypeError("Select at least one package to pack");
  const selected = new Set();
  const visiting = new Set();
  function include(value) {
    const name = typeof value === "string" ? value.replace(/^@fabric\//, "") : value;
    if (!published.includes(name)) throw new TypeError(`Unknown Fabric package ${String(value)}`);
    if (selected.has(name)) return;
    if (visiting.has(name)) throw new Error(`Workspace dependency cycle at ${name}`);
    visiting.add(name);
    const manifest = JSON.parse(readFileSync(join(root, "packages", name, "package.json"), "utf8"));
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (dependency.startsWith("@fabric/")) include(dependency);
    }
    visiting.delete(name);
    selected.add(name);
  }
  for (const name of requested) include(name);
  return [...selected];
}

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

/** The package.json a tarball ships: compiled entry points, no workspace-only fields. */
export function publishedManifest(manifest, extraFiles = []) {
  const { private: _private, scripts: _scripts, devDependencies: _dev, files: _files, ...rest } = manifest;
  return {
    ...rest,
    ...(manifest.exports && { exports: Object.fromEntries(Object.entries(manifest.exports).map(([path, target]) => [path, compiled(target)])) }),
    files: ["dist/src", ...extraFiles],
    publishConfig: { access: "public" },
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

/**
 * Stage and pack every published package into `out`.
 * Returns one entry per tarball: name, path, packed size, and each file with its size.
 */
export function packPackages(out, { buildDir = join(root, "dist"), packages: requested = published, preview } = {}) {
  const packages = selectedPackages(requested);
  const cliBundle = "dist/cli/main.mjs";
  if (packages.includes("cli")) {
    requireFile(join(root, "packages/cli", cliBundle), "Run npm run build first.");
    for (const file of ["node/mf-manifest.json", "web/mf-manifest.json", "client/index.html", "span/linux-arm64/fabric-span", "span/linux-arm64/mix-work", "span/manifest.json"]) requireFile(join(buildDir, file), "Run npm run build first.");
  }
  mkdirSync(out, { recursive: true });
  const staging = mkdtempSync(join(tmpdir(), "fabric-pack-"));
  try {
    return packages.map(name => {
      const directory = join(root, "packages", name);
      const compiledDir = join(directory, "dist/src");
      const stage = join(staging, name);
      copyCompiled(join(directory, "src"), compiledDir, join(stage, "dist/src"));
      const extra = [];
      if (name === "guest") {
        mkdirSync(join(stage, "dist/vendor"), { recursive: true });
        for (const entry of ["9p", "snapshot"]) {
          for (const extension of ["mjs", "d.mts"]) {
            const file = `dist/vendor/${entry}.${extension}`;
            requireFile(join(directory, file), "Run npm run build first.");
            cpSync(join(directory, file), join(stage, file));
            extra.push(file);
          }
        }
      }
      if (name === "cli") {
        mkdirSync(join(stage, "dist/cli"), { recursive: true });
        cpSync(join(directory, cliBundle), join(stage, cliBundle));
        extra.push(cliBundle);
        // The native helper is built per host and not shipped; see RELEASING.md.
        cpSync(join(buildDir, "node"), join(stage, "remote/node"), {
          recursive: true,
          filter: path => relative(join(buildDir, "node"), path) !== "native",
        });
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
        extra.push("remote");
      }
      const manifest = publishedManifest(JSON.parse(readFileSync(join(directory, "package.json"), "utf8")), extra);
      if (preview) {
        const { repository, sha } = preview;
        if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[a-f0-9]{40}$/.test(sha)) {
          throw new Error("Preview packages require a GitHub owner/repository and full commit SHA");
        }
        manifest.version = `0.0.0-preview.${sha}`;
        for (const dependency of Object.keys(manifest.dependencies ?? {})) {
          if (dependency.startsWith("@fabric/")) {
            manifest.dependencies[dependency] = `https://pkg.pr.new/${repository}/${dependency}@${sha}`;
          }
        }
      }
      if (manifest.dependencies?.unkernel) {
        bundleUnkernel(stage);
        manifest.bundleDependencies = ["unkernel"];
      }
      writeFileSync(join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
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
