import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { copyCompiled, publishedManifest } from "../scripts/pack.mjs";
import { root } from "../scripts/package-scope.mjs";
import { productionShared } from "../scripts/production-shared.mjs";

const require = createRequire(import.meta.url);
const rspack = require("@rspack/core");
const { ModuleFederationPlugin } = require("@module-federation/enhanced/rspack");

const releaseRefused = "ReleaseRefused";
const loaderError = "An application host needs a module loader";
const workerError = "A worker host bootstrap must be a trusted local file";
const fleetError = "Guest receipt does not match the submission";
const effectId = "~effect/Effect";
const sdkWorker = "unkernel-worker";

test("shared tree shaking is enabled only for side-effect-free packages that do not opt out", () => {
  const shared = productionShared({
    unkernel: { singleton: true, requiredVersion: false, treeShaking: false },
    "@fabric/application": { singleton: true, requiredVersion: false },
    effect: { singleton: true, requiredVersion: false },
    "not-a-real-package": { requiredVersion: false },
    absent: { import: false, requiredVersion: false },
  });
  assert.equal(shared.unkernel.treeShaking, false);
  assert.equal(shared["@fabric/application"].treeShaking, true);
  assert.equal(Object.hasOwn(shared.effect, "treeShaking"), false);
  assert.equal(Object.hasOwn(shared["not-a-real-package"], "treeShaking"), false);
  assert.equal(Object.hasOwn(shared.absent, "treeShaking"), false);
});

const packageNames = ["contract", "peer", "client", "guest", "application"];

function ensureCompiled() {
  execFileSync(join(root, "node_modules/typescript/bin/tsc"), ["-b", ...packageNames.map(name => `packages/${name}`), "--pretty", "false"], {
    cwd: root, stdio: "inherit",
  });
  execFileSync(join(root, "node_modules/.bin/rslib"), ["build", ...packageNames.flatMap(name => ["--lib", name])], {
    cwd: root, stdio: "inherit",
  });
}

function stagePackages(directory) {
  ensureCompiled();
  const modules = join(directory, "node_modules");
  mkdirSync(join(modules, "@fabric"), { recursive: true });
  mkdirSync(join(modules, "@module-federation"), { recursive: true });
  for (const name of packageNames) {
    const source = join(root, "packages", name);
    const stage = join(modules, "@fabric", name);
    copyCompiled(join(source, "src"), join(source, "dist/src"), join(stage, "dist/src"));
    const manifest = publishedManifest(JSON.parse(readFileSync(join(source, "package.json"), "utf8")));
    writeFileSync(join(stage, "package.json"), JSON.stringify(manifest));
  }
  symlinkSync(join(root, "node_modules/effect"), join(modules, "effect"));
  symlinkSync(join(root, "node_modules/unkernel"), join(modules, "unkernel"));
  symlinkSync(join(root, "node_modules/@module-federation/runtime"), join(modules, "@module-federation/runtime"));
}

function emitted(directory) {
  const files = [];
  const visit = current => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.name.endsWith(".js")) files.push(path);
    }
  };
  visit(directory);
  return files.map(path => readFileSync(path, "utf8")).join("\n");
}

function build(directory, name, source, { target = "node", shared } = {}) {
  const entry = join(directory, `${name}.mjs`);
  const out = join(directory, "out", name);
  writeFileSync(entry, source);
  const compiler = rspack({
    mode: "production",
    context: directory,
    target,
    entry: { host: entry },
    output: { path: out, filename: "[name].js", publicPath: "/", clean: true },
    optimization: {
      minimize: true,
      usedExports: true,
      sideEffects: true,
      providedExports: true,
      innerGraph: true,
    },
    externals: [({ request }, callback) => {
      if (request?.startsWith("node:")) callback(null, `commonjs ${request}`);
      else callback();
    }],
    plugins: shared ? [new ModuleFederationPlugin({
      name: "host",
      filename: "remoteEntry.js",
      dts: false,
      manifest: true,
      shared,
    })] : [],
  });
  return new Promise((resolve, reject) => {
    compiler.run((error, stats) => {
      compiler.close(() => {});
      if (error) return reject(error);
      const info = stats.toJson({ errors: true, warnings: false });
      if (stats.hasErrors()) return reject(new Error(info.errors.map(item => item.message).join("\n")));
      const text = emitted(out);
      const statsPath = join(out, "mf-stats.json");
      resolve({ text, stats: existsSync(statsPath) ? JSON.parse(readFileSync(statsPath, "utf8")) : undefined });
    });
  });
}

test("a production host keeps used packed exports and drops unused SDK, Effect and worker modules", { timeout: 120_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "fabric-treeshake-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  stagePackages(directory);

  const narrow = await build(directory, "narrow", `import { ReleaseRefused } from "@fabric/client";\nglobalThis.kept = ReleaseRefused;\n`);
  assert.match(narrow.text, new RegExp(releaseRefused));
  assert.equal(narrow.text.includes(effectId), false);
  assert.equal(narrow.text.includes(workerError), false);
  assert.equal(narrow.text.includes(sdkWorker), false);

  const errors = await build(directory, "errors", `import { FabricUnavailableError } from "@fabric/guest/errors";\nglobalThis.kept = FabricUnavailableError;\n`);
  assert.match(errors.text, /Fabric needs /);
  assert.equal(errors.text.includes(sdkWorker), false);

  const local = await build(directory, "local", `import { createLocalApplicationHost } from "@fabric/application";\nglobalThis.kept = createLocalApplicationHost;\n`);
  assert.match(local.text, new RegExp(loaderError));
  assert.equal(local.text.includes(workerError), false);
  assert.equal(local.text.includes(sdkWorker), false);

  const worker = await build(directory, "worker", `import { createWorkerApplicationHost } from "@fabric/application/worker";\nglobalThis.kept = createWorkerApplicationHost;\n`);
  assert.match(worker.text, new RegExp(workerError));
  assert.equal(worker.text.includes(sdkWorker), false);

  const fleet = await build(directory, "fleet", `import { EnrolledProviderPool } from "@fabric/client";\nglobalThis.kept = EnrolledProviderPool;\n`);
  assert.match(fleet.text, new RegExp(fleetError));
  assert.equal(fleet.text.includes(workerError), false);
  assert.equal(fleet.text.includes(sdkWorker), false);

  const browser = await build(directory, "browser", `import { browserMachine } from "@fabric/client/browser";\nglobalThis.kept = browserMachine;\n`, { target: "web" });
  assert.match(browser.text, new RegExp(effectId));
  assert.equal(browser.text.includes(sdkWorker), false);
  assert.equal(browser.text.includes(workerError), false);

  const shared = await build(directory, "shared", `import { createLocalApplicationHost } from "@fabric/application";\nglobalThis.kept = createLocalApplicationHost;\n`, {
    shared: productionShared({ "@fabric/application": { singleton: true, requiredVersion: false } }),
  });
  assert.match(shared.text, new RegExp(loaderError));
  assert.equal(shared.text.includes(workerError), false);
  assert.equal(shared.text.includes(sdkWorker), false);
  const application = shared.stats.shared.find(item => item.name === "@fabric/application");
  assert.ok(application.usedExports.includes("createLocalApplicationHost"));
});
