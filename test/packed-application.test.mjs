import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildApplicationRelease, publisher } from "../demos/application/release.mjs";
import { packPackages } from "../scripts/pack.mjs";
import { root } from "../scripts/package-scope.mjs";

// This function is written into the empty installation and executed by a new
// Node process. Its imports can resolve only the packages unpacked there.
async function installedApplicationSmoke() {
  const assert = (await import("node:assert/strict")).default;
  const { randomBytes } = await import("node:crypto");
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { createApplicationFabric } = await import("@fabric/application");
  const { createWorkerApplicationHost } = await import("@fabric/application/worker");
  const { createHttpApplicationHost, serveApplicationHost } = await import("@fabric/application/http");
  const { createDemoHost } = await import("./host.mjs");
  const { Counter, Summary } = await import("./api.mjs");
  const config = JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8"));
  for (const name of ["application", "client", "contract", "peer"]) {
    assert.equal(fileURLToPath(import.meta.resolve(`@fabric/${name}`)), join(process.cwd(), "node_modules", "@fabric", name, "dist/src/index.js"));
  }

  const cleanups = [];
  try {
    const local = await createDemoHost({ id: "local", directory: config.release, cache: join(process.cwd(), "local-cache"), pins: config.pins });
    cleanups.push(() => local.host.dispose());
    const serverHost = await createDemoHost({ id: "server", directory: config.release, cache: join(process.cwd(), "server-cache"), pins: config.pins });
    cleanups.push(() => serverHost.host.dispose());
    const token = randomBytes(32).toString("hex");
    const server = await serveApplicationHost({ host: serverHost.host, token });
    cleanups.push(() => server.close());
    const http = await createHttpApplicationHost({ url: server.url, token, id: "server" });
    cleanups.push(() => http.dispose());
    const worker = await createWorkerApplicationHost({
      module: new URL("./host.mjs", import.meta.url), id: "worker",
      data: { id: "worker", directory: config.release, cache: join(process.cwd(), "worker-cache"), pins: config.pins },
    });
    cleanups.push(() => worker.dispose());
    const fabric = createApplicationFabric({ hosts: [local.host, worker, http] });
    cleanups.push(() => fabric.dispose());

    const counter = await fabric.create({ name: "counter", contract: Counter, placement: { host: "local" }, resources: { state: "state" } });
    assert.equal(await counter.add(2), 2);
    assert.equal(await counter.add(3), 5);
    assert.equal(counter.local.state, local.state);
    const summary = await fabric.create({ name: "summary", contract: Summary, placement: { with: "counter" }, dependencies: { counter: "counter" } });
    assert.equal(summary.local.counter, counter.local);
    assert.deepEqual({ ...await summary.read(null) }, { count: 5, release: "installed" });
    await assert.rejects(counter.close(), /required|dependent|in use/i);

    const remoteCounter = await fabric.create({ name: "worker-counter", contract: Counter, placement: { host: "worker" }, resources: { state: "state" } });
    assert.equal(await remoteCounter.add(7), 7);
    const remoteSummary = await fabric.create({ name: "worker-summary", contract: Summary, placement: { host: "local" }, dependencies: { counter: "worker-counter" } });
    assert.deepEqual({ ...await remoteSummary.read(null) }, { count: 7, release: "installed" });

    const served = await fabric.create({ name: "http-counter", contract: Counter, placement: { host: "server" }, resources: { state: "state" } });
    assert.equal(await served.add(11), 11);
    const connection = await createHttpApplicationHost({ url: server.url, token, id: "server" });
    const observer = createApplicationFabric({ hosts: [connection] });
    cleanups.push(() => connection.dispose());
    cleanups.push(() => observer.dispose());
    const attached = await observer.attach({ host: "server", name: "http-counter" }, Counter);
    assert.equal(await attached.read(null), 11);
    await observer.dispose();
    await connection.dispose();
    assert.equal(await served.read(null), 11);

    await fabric.dispose();
    assert.equal(local.state.closed, 1);
    assert.equal(serverHost.state.closed, 1);
    console.log("Installed application packages passed local, worker and HTTP service checks without kernels.");
  } finally {
    const failures = [];
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, "Installed application cleanup failed");
  }
}

test("packed application packages run compiled local, worker and HTTP services without a guest build", { timeout: 90_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "fabric-packed-application-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const missingBuild = join(directory, "missing-guest-build");
  assert.equal(existsSync(missingBuild), false);

  // A fresh checkout can prove this path without building either guest kernel.
  execFileSync(join(root, "node_modules/.bin/tsc"), ["-b", "packages/application"], { cwd: root, encoding: "utf8", timeout: 30_000 });
  execFileSync(process.execPath, ["scripts/build-packages.mjs", "--packages", "application"], {
    cwd: root, encoding: "utf8", timeout: 30_000,
  });
  const tarballs = packPackages(join(directory, "tarballs"), { packages: ["application"], buildDir: missingBuild });
  assert.deepEqual(tarballs.map(item => item.name), ["@fabric/contract", "@fabric/peer", "@fabric/client", "@fabric/application"]);
  const modules = join(directory, "node_modules");
  for (const tarball of tarballs) {
    const files = tarball.files.map(item => item.path);
    assert.deepEqual(files.filter(file => /\.[mc]?ts$/.test(file) && !/\.d\.[mc]?ts$/.test(file)), [], `${tarball.name} needs no TypeScript loader`);
    assert.deepEqual(files.filter(file => /\.wasm(?:\.gz)?$/.test(file) || file.startsWith("remote/") || file.startsWith("node_modules/unkernel/")), [], `${tarball.name} contains no guest assets`);
    assert.equal(tarball.manifest.dependencies?.["@fabric/guest"], undefined);
    assert.equal(tarball.manifest.dependencies?.unkernel, undefined);
    const target = join(modules, tarball.name);
    mkdirSync(target, { recursive: true });
    execFileSync("tar", ["-xzf", tarball.path, "-C", target, "--strip-components=1"]);
  }
  assert.ok(existsSync(join(modules, "@fabric/application/dist/src/worker-entry.js")), "compiled worker bootstrap is shipped");

  // Copy the exact external runtime closure. No symlink points back to source,
  // and no npm install or network request is needed for the test installation.
  const copied = new Set();
  function copyDependency(name) {
    if (copied.has(name) || name.startsWith("@fabric/")) return;
    copied.add(name);
    const source = join(root, "node_modules", name);
    const target = join(modules, name);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(source, target, { recursive: true, dereference: true });
    const manifest = JSON.parse(readFileSync(join(target, "package.json"), "utf8"));
    for (const dependency of Object.keys(manifest.dependencies ?? {})) copyDependency(dependency);
  }
  for (const tarball of tarballs) {
    for (const dependency of Object.keys(tarball.manifest.dependencies ?? {})) copyDependency(dependency);
  }
  assert.deepEqual([...copied].sort(), ["@module-federation/error-codes", "@module-federation/runtime", "@module-federation/runtime-core", "@module-federation/sdk", "effect"]);
  for (const entry of readdirSync(modules, { recursive: true, withFileTypes: true })) {
    assert.equal(lstatSync(join(entry.parentPath, entry.name)).isSymbolicLink(), false, "installed packages never borrow checkout sources");
  }

  const releaseDirectory = join(directory, "release");
  const release = await buildApplicationRelease(releaseDirectory, "installed");
  assert.deepEqual(release.manifest.kernels, []);
  cpSync(join(root, "demos/application/host.mjs"), join(directory, "host.mjs"));
  cpSync(join(root, "demos/application/src/api.js"), join(directory, "api.mjs"));
  writeFileSync(join(directory, "config.json"), JSON.stringify({ release: releaseDirectory, pins: [{ publisher, artifactManifest: release.digest }] }));
  writeFileSync(join(directory, "consumer.mjs"), `await (${installedApplicationSmoke.toString()})();\n`);
  const result = spawnSync(process.execPath, [join(directory, "consumer.mjs")], {
    cwd: directory, encoding: "utf8", timeout: 30_000,
    env: { ...process.env, NODE_OPTIONS: "", NODE_PATH: "", UNKERNEL_BUILD_DIR: missingBuild, FABRIC_NATIVE_IMAGE_DIR: missingBuild },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /Installed application packages passed local, worker and HTTP service checks without kernels/);
  assert.equal(existsSync(missingBuild), false);
  assert.equal(existsSync(join(modules, "@fabric/guest")), false);
  assert.equal(existsSync(join(modules, "unkernel")), false);
});
