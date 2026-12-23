import "./private-home.mjs";
import { createHash } from "node:crypto";
import { tar } from "./root-tar.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { packPackages } from "../scripts/pack.mjs";
import { root } from "../scripts/package-scope.mjs";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { federationDirectory, needsFederationBuild } from "./built-checkout.mjs";

// Packing needs the compiled packages and the Node remote from npm run build.
const needsBuild = needsFederationBuild || (!existsSync(join(root, "packages/cli/dist/cli/main.mjs")) && "needs a built checkout: run npm run build");
const { UNKERNEL_BUILD_DIR, FABRIC_NATIVE_IMAGE_DIR, ...env } = process.env;

/** Runs without blocking, so that the tests of this file overlap. */
function node(args, { cwd, home, extra, timeout } = {}) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, { cwd, timeout, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
      env: { ...env, ...(home && { FABRIC_HOME: home }), ...extra } }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ status: error?.code ?? 0, stdout, stderr });
    });
  });
}

// Packing happens once. Each test then has its own Fabric home, so the tests run beside each other.
describe("the packed CLI ships JavaScript, and its bin runs from node_modules", { skip: needsBuild, concurrency: 4 }, () => {
  let directory, tarballs, cli, bin, modules, main, amd64Agent, taskSource, release, pin;
  const callFrom = (home, ...args) => node([main, ...args], { cwd: directory, home: join(directory, home) });

  before(async () => {
    directory = mkdtempSync(join(tmpdir(), "fabric-packed-"));
    // A host without an AMD64 C toolchain builds only the ARM64 agent.
    amd64Agent = "linux-amd64" in JSON.parse(readFileSync(join(federationDirectory, "span/manifest.json"), "utf8"));
    tarballs = packPackages(join(directory, "out"), { buildDir: federationDirectory });
    cli = tarballs.find(tarball => tarball.name === "@fabric/cli");
    assert.ok(cli);
    bin = cli.manifest.bin.fabric.replace(/^\.\//, "");
    // Lay the tarballs out as npm would, with third-party dependencies from this checkout.
    modules = join(directory, "node_modules");
    for (const { name, path, manifest } of tarballs) {
      const target = join(modules, name);
      mkdirSync(target, { recursive: true });
      execFileSync("tar", ["-xzf", path, "-C", target, "--strip-components=1"]);
      const bundled = new Set(manifest.bundleDependencies);
      for (const dependency of Object.keys(manifest.dependencies ?? {}).filter(name => !name.startsWith("@fabric/") && !bundled.has(name))) {
        const link = join(modules, dependency);
        if (existsSync(link)) continue;
        mkdirSync(dirname(link), { recursive: true });
        symlinkSync(join(root, "node_modules", dependency), link);
      }
    }
    main = join(modules, "@fabric/cli", bin);

    taskSource = join(directory, "author");
    mkdirSync(taskSource);
    writeFileSync(join(taskSource, "fabric.ts"), `export const project = {
      cpus: 3,
      placement: { requires: ["arm"] },
    } as const;

    export const task = { name: "demo.test", requires: ["wasm"] };
    export function run(args: string[]) { return ["echo", ...args]; }`);
    const built = await callFrom("build-home", "build", "--json", join(taskSource, "fabric.ts"));
    assert.equal(built.status, 0, built.stderr);
    const published = JSON.parse(built.stdout);
    ({ directory: release, pin } = published);
    assert.deepEqual(published.tasks, ["demo.test"]);
    const sealed = JSON.parse(readFileSync(join(release, "artifact-manifest.json"), "utf8"));
    assert.deepEqual(sealed.capabilities["demo.test"].task, { requires: ["wasm"] });
    assert.deepEqual(readdirSync(taskSource), ["fabric.ts"]);
  }, { timeout: 180_000 });
  after(() => rmSync(directory, { recursive: true, force: true }));

  it("packs only what an install needs", () => {
    const paths = new Set(cli.files.map(file => file.path));
    // Node strips types only outside node_modules, so no tarball may need it.
    for (const { name, files } of tarballs) {
      assert.deepEqual(files.map(file => file.path).filter(path => /\.[mc]?ts$/.test(path) && !/\.d\.[mc]?ts$/.test(path)), [], name);
    }
    assert.equal(bin, "dist/cli/main.mjs");
    assert.deepEqual([...paths].filter(path => path.startsWith("dist/cli/")), [bin]);
    assert.ok(!paths.has("dist/src/command.js"), "the command runs only as the bundle");
    assert.ok(paths.has(bin));
    assert.ok(paths.has("dist/session/host.mjs"), "the SDK carries its standalone guest host");
    for (const file of ["remote/package.json", "remote/node/mf-manifest.json", "remote/node/remoteEntry.js", "remote/node/unkernel.wasm",
      "remote/node/LICENSE", "remote/node/LICENSE-MIT", "remote/node/THIRD-PARTY.md",
      "remote/span/linux-arm64/fabric-span", "remote/span/linux-arm64/mix-work", "remote/span/linux-arm64/span-stub", "remote/span/linux-arm64/span-start", "remote/span/manifest.json",
      ...(amd64Agent ? ["fabric-span", "span-stub", "span-start"].map(name => "remote/span/linux-amd64/" + name) : [])]) {
      assert.ok(paths.has(file), file);
    }
    assert.deepEqual([...paths].filter(path => /^(?:setup|remote\/bazel|remote\/node\/native)\//.test(path)), []);
    assert.equal(cli.manifest.optionalDependencies, undefined, "a local tarball set has no registry to resolve other platforms from");
    const platforms = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];
    assert.deepEqual(tarballs.map(tarball => tarball.name).filter(name => name.startsWith("@fabric/native-")), platforms.map(key => "@fabric/native-" + key));
    for (const key of platforms) {
      const { manifest, files } = tarballs.find(tarball => tarball.name === "@fabric/native-" + key);
      assert.deepEqual([manifest.os, manifest.cpu, manifest.version], [[key.split("-")[0]], [key.split("-")[1]], cli.manifest.version]);
      assert.deepEqual(files.map(file => file.path).sort(), [`bazel/${key}`, "bazel/manifest.json", "package.json"], key);
    }
    for (const file of ["remote/client/index.html", "remote/client/disk-worker.js", "remote/web/mf-manifest.json", "remote/web/remoteEntry.js"]) {
      assert.ok(paths.has(file), file);
    }
    assert.ok(!paths.has("remote/client/disk-worker.html"));
    assert.deepEqual([...paths].filter(path => /^remote\/web\/.*\.wasm/.test(path)), [], "the web remote shares the Node remote's kernels");

    // Only the guest needs the unkernel SDK, and it carries the SDK's JavaScript without the stock kernel.
    const needsUnkernel = tarballs.filter(({ manifest }) => manifest.dependencies?.unkernel).map(({ name }) => name);
    assert.deepEqual(needsUnkernel, ["@fabric/guest"]);
    const guest = tarballs.find(tarball => tarball.name === "@fabric/guest");
    assert.deepEqual(guest.manifest.bundleDependencies, ["unkernel"]);
    const sdk = guest.files.map(file => file.path).filter(path => path.startsWith("node_modules/unkernel/"));
    assert.ok(sdk.includes("node_modules/unkernel/dist/node.mjs"));
    assert.deepEqual(sdk.filter(path => path.endsWith(".wasm")), []);
    assert.match(readFileSync(main, "utf8"), /^#!\/usr\/bin\/env node\n/);
  });

  it("plans and runs a project with the settings in fabric.ts", { timeout: 180_000 }, async () => {
    const help = await callFrom("project-home", "--help");
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /fabric run/);

    const planned = await callFrom("project-home", "run", "--project", taskSource, "--placement", "project",
      "--dry-run", "--json", "--", "echo", "packed project");
    assert.equal(planned.status, 0, planned.stderr + planned.stdout);
    const plan = JSON.parse(planned.stdout);
    assert.equal(plan.program, "echo");
    assert.equal(plan.filesystem, "stock Linux");
    assert.deepEqual(plan.requested, { cpus: 3 });
    assert.equal(plan.mode, "fleet");
    assert.equal(plan.placement, "fleet");
    assert.match(plan.reason, /Requires arm64/);

    const showCache = 'printf "%s\\n%s\\n" "$npm_config_cache" "$TURBO_CACHE_DIR"';
    writeFileSync(join(taskSource, "fabric.ts"), `export const project = {
      cache: true,
      prepare: ${JSON.stringify(["sh", "-c", showCache])},
    } as const;`);
    const cacheHome = "cache-home";
    for (const action of ["run", "prepare"]) {
      const args = [cacheHome, action, "--project", taskSource, "--dry-run", "--json"];
      const chosen = await callFrom(...args, "--", "sh");
      assert.equal(chosen.status, 0, chosen.stderr);
      const local = JSON.parse(chosen.stdout);
      assert.equal(local.mode, "local");
      assert.deepEqual(local.files, [{ source: realpathSync(taskSource), at: "/workspace", mode: "rw" }]);

      const override = await callFrom(...args, "--on", "override", "--", "sh");
      assert.equal(override.status, 0, override.stderr);
      assert.equal(JSON.parse(override.stdout).placement, "override");
    }
    assert.equal(existsSync(join(directory, cacheHome)), false);
    assert.deepEqual(readdirSync(taskSource), ["fabric.ts"]);
    for (const action of ["run", "prepare"]) {
      const result = await callFrom(cacheHome, action, "--project", taskSource, "--cpus", "1", "--memory-mib", "256",
        "--env", "TURBO_CACHE_DIR=/tmp/custom-turbo", "--", "sh", ...(action === "run" ? ["-c", showCache] : []));
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.equal(result.stdout, "/workspace/.fabric-cache/linux-arm64/npm\n/tmp/custom-turbo\n");
    }
    const projectCache = join(taskSource, ".fabric-cache");
    assert.equal(readFileSync(join(projectCache, ".gitignore"), "utf8"), "*\n");
    assert.match(readFileSync(join(projectCache, "CACHEDIR.TAG"), "utf8"), /^Signature: /);
  });

  it("reports the installed package in doctor, and refuses a stale platform package", { timeout: 180_000 }, async () => {
    const bazel = await callFrom("doctor-home", "bazel", "--socket", "relative.sock");
    assert.notEqual(bazel.status, 0);
    assert.match(bazel.stderr, /absolute.*path/);
    const doctor = await callFrom("doctor-home", "doctor");
    assert.equal(doctor.status, 0, doctor.stderr + doctor.stdout);
    assert.match(doctor.stdout, /from the installed package at .*node_modules\/@fabric\/cli\n/);
    assert.match(doctor.stdout, /wasm \(emulated\) ready\. Kernel SHA-256 [0-9a-f]{64}\n/);
    assert.match(doctor.stdout, new RegExp(`@fabric/native-${process.platform}-${process.arch} has no guest image, so native-vm is unavailable\\.`));
    assert.doesNotMatch(doctor.stdout, /^native-vm \(native\) unavailable\..*scripts\/build-(?:native\.mjs|native-vm-image\.sh)/m);

    // Editing the platform package needs an install of its own, away from the tests that run beside this one.
    const copy = join(directory, "stale", "node_modules");
    cpSync(modules, copy, { recursive: true, verbatimSymlinks: true });
    const nativeManifest = join(copy, `@fabric/native-${process.platform}-${process.arch}/package.json`);
    writeFileSync(nativeManifest, JSON.stringify({ ...JSON.parse(readFileSync(nativeManifest, "utf8")), version: "0.0.0-stale" }));
    const stale = await node([join(copy, "@fabric/cli", bin), "doctor"], { cwd: directory, home: join(directory, "doctor-home") });
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /Expected @fabric\/native-.* version .*found .*0\.0\.0-stale/);
  });

  it("runs a portable guest from an empty directory", { timeout: 180_000 }, async () => {
    const empty = join(directory, "empty");
    mkdirSync(empty);
    const portable = await node([main, "run", "--preset", "portable", "--no-project", "--", "uname", "-sm"],
      { cwd: empty, home: join(directory, "portable-home") });
    assert.equal(portable.status, 0, portable.stderr);
    assert.equal(portable.stdout, "Linux aarch64\n");
    assert.deepEqual(readdirSync(empty), []);
  });

  it("merges layers with the installed guest worker", async () => {
    // The bundled CLI starts this thread from another package's file, so resolve it from beside the bundle.
    const layer = join(directory, "layer.tar"), probe = join(dirname(main), "merge-probe.mjs");
    writeFileSync(layer, tar([{ path: "file", data: "packed" }]));
    writeFileSync(probe, `const { mergeLayers } = await import(import.meta.resolve("@fabric/guest/image-merge"));
      await using merged = await mergeLayers({ layers: [{ path: process.argv[2], compression: "none", diffId: process.argv[3] }],
        signal: AbortSignal.timeout(60_000), maxBytes: 2 ** 20 });
      console.log(merged.archiveBytes);`);
    const merged = await node([probe, layer, createHash("sha256").update(readFileSync(layer)).digest("hex")], { cwd: directory, home: join(directory, "merge-home") });
    rmSync(probe);
    assert.equal(merged.status, 0, merged.stderr);
    assert.equal(merged.stdout, "2048\n");
  });

  it("runs the README's library example", { timeout: 180_000 }, async () => {
    const readme = readFileSync(join(root, "README.md"), "utf8");
    const sample = /^### The library\n[\s\S]*?^```js\n([\s\S]*?)^```/m.exec(readme)?.[1];
    assert.ok(sample, "The library example in the README");
    const library = await node(["--input-type=module", "--eval", sample], { cwd: directory, home: join(directory, "library-home"), timeout: 120_000 });
    assert.equal(library.status, 0, library.stderr);
    assert.equal(library.stdout, "0 Linux aarch64\n");
    const imported = await node(["--input-type=module", "--eval",
      'import { runNativeJob } from "@fabric/guest/native-job"; if (typeof runNativeJob !== "function") process.exit(1);',
    ], { cwd: directory, home: join(directory, "library-home") });
    assert.equal(imported.status, 0, imported.stderr);
  });

  it("writes a portable bench record to the working directory", { timeout: 180_000 }, async () => {
    const cwd = join(directory, "bench-portable");
    mkdirSync(cwd);
    const bench = await node([main, "bench", "portable", "--rounds", "1"], { cwd, home: join(cwd, "home") });
    assert.equal(bench.status, 0, bench.stderr + bench.stdout);
    assert.equal(readdirSync(cwd).filter(name => /^portable-.*\.json$/.test(name)).length, 1);
  });

  for (const name of ["checkout", "installed"]) {
    it(`${name} bench mount finds its build from an empty directory`, { timeout: 180_000 }, async () => {
      const cwd = join(directory, `${name}-mount`);
      mkdirSync(cwd);
      const cliMain = name === "checkout" ? join(root, "packages/cli", bin) : main;
      const result = await node([cliMain, "bench", "mount", "--rounds", "1", ...(name === "checkout" ? ["--out", "."] : [])],
        { cwd, home: join(cwd, "home"), timeout: 150_000, extra: name === "checkout" ? { UNKERNEL_BUILD_DIR: federationDirectory } : {} });
      assert.equal(result.status, 0, result.stderr + result.stdout);
      const records = readdirSync(cwd).filter(file => file.startsWith("mount-") && file.endsWith(".json"));
      assert.equal(records.length, 1);
      const record = JSON.parse(readFileSync(join(cwd, records[0]), "utf8"));
      assert.equal(record.schema, 2);
      assert.equal(record.mode, "mount");
      assert.equal(record.runs[0].status, "passed");
    });
  }

  it("runs a span and generated bindings against a provider it starts", { skip: unixSocketUnavailable, timeout: 180_000 }, async t => {
    const home = join(directory, "span-home");
    const provider = spawn(process.execPath, [main, "up", "--name", "packed-span", "--publish-release", release, "--listen", "127.0.0.1:0", "--no-announce"], {
      cwd: directory, env: { ...env, FABRIC_HOME: home }, stdio: ["ignore", "pipe", "pipe"],
    });
    const stopped = once(provider, "close");
    t.after(async () => { if (provider.exitCode === null && provider.signalCode === null) provider.kill("SIGTERM"); await stopped; });
    const lines = createInterface({ input: provider.stdout });
    let diagnostic = "";
    provider.stderr.on("data", chunk => { diagnostic += chunk.toString(); });
    await Promise.race([
      once(lines, "line", { signal: t.signal }).then(([line]) => assert.match(line, /^Fabric .* provider packed-span /)),
      stopped.then(([code, signal]) => assert.fail(`Provider stopped at ${code ?? signal}. ${diagnostic}`)),
    ]);
    const generated = await callFrom("span-home", "bindgen", "--pin", pin);
    assert.equal(generated.status, 0, generated.stderr);
    const checked = await callFrom("span-home", "bindgen", "--pin", pin, "--check");
    assert.equal(checked.status, 0, checked.stderr);
    const bound = await node(["--input-type=module", "--eval", `
      import assert from "node:assert/strict";
      import { createFabric, providerNames } from "./fabric.generated.ts";
      await using client = createFabric();
      assert.deepEqual(providerNames, ["packed-span"]);
      assert.deepEqual(Object.keys(client.tasks), ["demo.test"]);
    `], { cwd: directory, home });
    assert.equal(bound.status, 0, bound.stderr);
    const span = await callFrom("span-home", "span", "--backend", "wasm", "--memory-mib", "128", "--", "sh", "-c", "echo packed span");
    assert.equal(span.status, 0, span.stderr);
    assert.equal(span.stdout, "packed span\n");
    assert.match(span.stderr, /\nfabric: exit 0 · packed-span wasm · processes on 1 of 1 providers · \d+\.\d s · fabric explain [0-9a-f]{8}\n$/);
  });
});
