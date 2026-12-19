import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { launchChromium } from "../demos/consumer/chromium.mjs";
import { packPackages } from "../scripts/pack.mjs";
import { root } from "../scripts/package-scope.mjs";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { federationDirectory, needsFederationBuild } from "./built-checkout.mjs";

// Packing needs the compiled packages and the Node remote from npm run build.
const needsBuild = needsFederationBuild || (!existsSync(join(root, "packages/cli/dist/cli/main.mjs")) && "needs a built checkout: run npm run build");

test("the packed CLI ships JavaScript, and its bin runs from node_modules", { skip: needsBuild, timeout: 180_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "fabric-packed-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const tarballs = packPackages(join(directory, "out"), { buildDir: federationDirectory });
  const cli = tarballs.find(tarball => tarball.name === "@fabric/cli");
  assert.ok(cli);

  // Node strips types only outside node_modules, so no tarball may need it.
  for (const { name, files } of tarballs) {
    assert.deepEqual(files.map(file => file.path).filter(path => /\.[mc]?ts$/.test(path) && !/\.d\.[mc]?ts$/.test(path)), [], name);
  }
  const paths = new Set(cli.files.map(file => file.path));
  const bin = cli.manifest.bin.fabric.replace(/^\.\//, "");
  assert.equal(bin, "dist/cli/main.mjs");
  assert.deepEqual([...paths].filter(path => path.startsWith("dist/cli/")), [bin]);
  assert.ok(!paths.has("dist/src/command.js"), "the command runs only as the bundle");
  assert.ok(paths.has(bin));
  for (const file of ["remote/package.json", "remote/node/mf-manifest.json", "remote/node/remoteEntry.js", "remote/node/unkernel.wasm",
    "remote/node/LICENSE", "remote/node/LICENSE-MIT", "remote/node/THIRD-PARTY.md",
    "remote/bazel/manifest.json", "remote/bazel/darwin-arm64", "remote/bazel/darwin-x64", "remote/bazel/linux-arm64", "remote/bazel/linux-x64",
    "remote/span/linux-arm64/fabric-span", "remote/span/linux-arm64/mix-work", "remote/span/linux-arm64/span-stub", "remote/span/linux-arm64/span-start", "remote/span/manifest.json"]) {
    assert.ok(paths.has(file), file);
  }
  assert.ok(![...paths].some(path => path.startsWith("remote/node/native/")), "local packs exclude the build host helper");
  for (const file of [
    "scripts/build-native-vm-image.sh", "scripts/build-native.mjs", "scripts/native-image-check.mjs",
    "native/vz/unkernel-vz.swift", "native/vz/unkernel-vz.entitlements", "native/vm-image/Dockerfile",
    "native/vz/network/go.mod", "native/vz/network/go.sum", "native/vz/network/main.go",
    "native/vz/network/network.go", "native/vz/network/dns.go", "native/vz/network/udp_dns.go", "native/vz/network/relay.go",
    "native/vm-image/archive.go", "native/vm-image/agent/main.go", "native/vm-image/agent/network.go",
    "native/vm-image/agent/port_linux.go", "native/vm-image/agent/workspace_changes.go",
    "native/vm-image/agent/go.mod", "native/vm-image/agent/go.sum",
    "native/vm-image/kernel.config", "native/vm-image/kernel.arm64.config",
    "native/vm-image/kernel.arm64-64k.config", "native/vm-image/kernel.amd64.config",
    "native/vm-image/patches/9p-keep-direct-append-separate-from-writeback.patch",
  ]) assert.ok(paths.has(`setup/${file}`), `Missing native setup input: ${file}`);
  const setupPaths = [...paths].filter(path => path.startsWith("setup/"));
  assert.deepEqual(setupPaths.filter(path => path.endsWith("_test.go")), [], "native setup ships no Go tests");
  assert.deepEqual(setupPaths.filter(path => /(?:^|\/)build\//.test(path.slice("setup/".length))), [], "native setup ships no build output");
  assert.deepEqual(setupPaths.filter(path => /\/test(?:data)?\//.test(path) || /\.(?:a|bin|o|node)$/.test(path)), [], "native setup ships no test or build artifacts");
  assert.ok(![...paths].some(path => path.startsWith("setup/build/")));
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

  // Lay the tarballs out as npm would, with third-party dependencies from this checkout.
  const modules = join(directory, "node_modules");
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
  const main = join(modules, "@fabric/cli", bin);
  assert.match(readFileSync(main, "utf8"), /^#!\/usr\/bin\/env node\n/);
  const { UNKERNEL_BUILD_DIR, FABRIC_NATIVE_IMAGE_DIR, ...env } = process.env;
  const callFrom = (home, ...args) => spawnSync(process.execPath, [main, ...args], { cwd: directory, encoding: "utf8", env: { ...env, FABRIC_HOME: join(directory, home) } });
  const call = (...args) => callFrom("home", ...args);

  const help = call("--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /fabric run/);

  const taskSource = join(directory, "author");
  mkdirSync(taskSource);
  writeFileSync(join(taskSource, "fabric.ts"), `export const project = {
    cpus: 3,
    placement: { requires: ["arm"] },
  } as const;

  export const task = { name: "demo.test", requires: ["wasm"] };
  export function run(args: string[]) { return ["echo", ...args]; }`);
  const built = call("build", "--json", join(taskSource, "fabric.ts"));
  assert.equal(built.status, 0, built.stderr);
  const { directory: release, tasks, pin } = JSON.parse(built.stdout);
  assert.deepEqual(tasks, ["demo.test"]);
  const sealed = JSON.parse(readFileSync(join(release, "artifact-manifest.json"), "utf8"));
  assert.deepEqual(sealed.capabilities["demo.test"].task, { requires: ["wasm"] });
  assert.deepEqual(readdirSync(taskSource), ["fabric.ts"]);

  const planned = call("run", "--project", taskSource, "--placement", "project",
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
    placement: "auto",
    cache: true,
    prepare: ${JSON.stringify(["sh", "-c", showCache])},
  } as const;`);
  const autoHome = "auto-home";
  for (const action of ["run", "prepare"]) {
    const args = [autoHome, action, "--project", taskSource, "--dry-run", "--json"];
    const chosen = callFrom(...args, "--placement", "project", "--", "sh");
    assert.equal(chosen.status, 0, chosen.stderr);
    const fallback = JSON.parse(chosen.stdout);
    assert.equal(fallback.mode, "local");
    assert.match(fallback.reason, /No local provider.*Using placement from fabric\.ts/);
    assert.deepEqual(fallback.files, [{ source: realpathSync(taskSource), at: "/workspace", mode: "rw" }]);

    const override = callFrom(...args, "--on", "override", "--", "sh");
    assert.equal(override.status, 0, override.stderr);
    assert.equal(JSON.parse(override.stdout).placement, "override");
    assert.equal(callFrom(...args, "--placement", "project", "--network", "direct", "--", "sh").status, 2);
  }
  assert.equal(existsSync(join(directory, autoHome)), false);
  assert.deepEqual(readdirSync(taskSource), ["fabric.ts"]);
  for (const action of ["run", "prepare"]) {
    const result = callFrom(autoHome, action, "--project", taskSource, "--placement", "project", "--cpus", "1", "--memory-mib", "256",
      "--env", "TURBO_CACHE_DIR=/tmp/custom-turbo", "--", "sh", ...(action === "run" ? ["-c", showCache] : []));
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(result.stdout, "/workspace/.fabric-cache/linux-arm64/npm\n/tmp/custom-turbo\n");
  }
  const projectCache = join(taskSource, ".fabric-cache");
  assert.equal(readFileSync(join(projectCache, ".gitignore"), "utf8"), "*\n");
  assert.match(readFileSync(join(projectCache, "CACHEDIR.TAG"), "utf8"), /^Signature: /);

  const bazel = call("bazel", "--socket", "relative.sock");
  assert.notEqual(bazel.status, 0);
  assert.match(bazel.stderr, /absolute.*path/);
  const doctor = call("doctor");
  assert.equal(doctor.status, 0, doctor.stderr + doctor.stdout);
  assert.match(doctor.stdout, /from the installed package at .*node_modules\/@fabric\/cli\n/);
  assert.match(doctor.stdout, /wasm \(emulated\) ready\. Kernel SHA-256 [0-9a-f]{64}\n/);
  assert.match(doctor.stdout, /native-vm needs .*a Linux image, which this package does not ship\./);
  assert.doesNotMatch(doctor.stdout, /^native-vm \(native\) unavailable\..*scripts\/build-(?:native\.mjs|native-vm-image\.sh)/m);

  // The installed CLI finds its remote beside the package, so a guest runs from an empty working directory.
  const empty = join(directory, "empty");
  mkdirSync(empty);
  const portable = spawnSync(process.execPath, [main, "run", "--preset", "portable", "--no-project", "--", "uname", "-sm"], {
    cwd: empty, encoding: "utf8", env: { ...env, FABRIC_HOME: join(directory, "home") },
  });
  assert.equal(portable.status, 0, portable.stderr);
  assert.equal(portable.stdout, "Linux aarch64\n");
  assert.deepEqual(readdirSync(empty), []);

  const readme = readFileSync(join(root, "README.md"), "utf8");
  const sample = /^### The library\n[\s\S]*?^```js\n([\s\S]*?)^```/m.exec(readme)?.[1];
  assert.ok(sample, "The library example in the README");
  const library = spawnSync(process.execPath, ["--input-type=module", "--eval", sample], {
    cwd: directory, env, encoding: "utf8", timeout: 30_000,
  });
  assert.ifError(library.error);
  assert.equal(library.status, 0, library.stderr);
  assert.equal(library.stdout, "0 Linux aarch64\n");

  execFileSync(process.execPath, ["--input-type=module", "--eval",
    'import { runNativeJob } from "@fabric/guest/native-job"; if (typeof runNativeJob !== "function") process.exit(1);',
  ], { cwd: directory, env });

  // fabric bench portable writes its record to the working directory of an installed CLI.
  const bench = call("bench", "portable", "--rounds", "1");
  assert.equal(bench.status, 0, bench.stderr + bench.stdout);
  assert.equal(readdirSync(directory).filter(name => /^portable-.*\.json$/.test(name)).length, 1);

  const browser = await launchChromium();
  await browser?.close();
  const checkoutMain = join(root, "packages/cli", bin);
  for (const [name, cliMain] of [["checkout", checkoutMain], ["installed", main]]) {
    for (const mode of ["browser", "mount"]) {
      await t.test(`${name} bench ${mode} finds its build from an empty directory`, {
        skip: mode === "browser" && !browser && "needs Chromium",
      }, () => {
        const cwd = join(directory, `${name}-${mode}`);
        mkdirSync(cwd);
        const result = spawnSync(process.execPath, [
          cliMain, "bench", mode, "--rounds", "1", ...(name === "checkout" ? ["--out", "."] : []),
        ], { cwd, encoding: "utf8", timeout: 90_000, env: {
          ...env, FABRIC_HOME: join(cwd, "home"), ...(name === "checkout" && { UNKERNEL_BUILD_DIR: federationDirectory }),
        } });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr + result.stdout);
        const records = readdirSync(cwd).filter(file => file.startsWith(`${mode}-`) && file.endsWith(".json"));
        assert.equal(records.length, 1);
        const record = JSON.parse(readFileSync(join(cwd, records[0]), "utf8"));
        assert.equal(record.schema, 2);
        assert.equal(record.mode, mode);
        assert.equal(record.runs[0].status, "passed");
      });
    }
  }

  await t.test("the installed span loads its agent and runs a Wasm guest", { skip: unixSocketUnavailable }, async t => {
    const provider = spawn(process.execPath, [main, "up", "--name", "packed-span", "--publish-release", release, "--listen", "127.0.0.1:0", "--no-announce"], {
      cwd: directory, env: { ...env, FABRIC_HOME: join(directory, "home") }, stdio: ["ignore", "pipe", "pipe"],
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
    const generated = call("bindgen", "--pin", pin);
    assert.equal(generated.status, 0, generated.stderr);
    const checked = call("bindgen", "--pin", pin, "--check");
    assert.equal(checked.status, 0, checked.stderr);
    execFileSync(process.execPath, ["--input-type=module", "--eval", `
      import assert from "node:assert/strict";
      import { createFabric, providerNames } from "./fabric.generated.ts";
      await using client = createFabric();
      assert.deepEqual(providerNames, ["packed-span"]);
      assert.deepEqual(Object.keys(client.tasks), ["demo.test"]);
    `], { cwd: directory, env: { ...env, FABRIC_HOME: join(directory, "home") } });
    const span = call("span", "--backend", "wasm", "--memory-mib", "128", "--", "sh", "-c", "echo packed span");
    assert.equal(span.status, 0, span.stderr);
    assert.equal(span.stdout, "packed span\n");
    assert.match(span.stderr, /\nfabric: exit 0 · packed-span wasm · processes on 1 of 1 providers · \d+\.\d s · fabric explain [0-9a-f]{8}\n$/);
  });

  // Keep package and guest coverage when only the control-socket capability is unavailable.
  await t.test("the packed fabric open serves its page, web remote and kernel", { skip: unixSocketUnavailable, timeout: 30_000 }, async t => {
    const open = spawn(process.execPath, [main, "open", "--no-browser"], { cwd: directory, env: { ...env, FABRIC_HOME: join(directory, "home") } });
    const exited = once(open, "close");
    t.after(async () => { if (open.exitCode === null && open.signalCode === null) open.kill("SIGKILL"); await exited; });
    const [line] = await Promise.race([
      once(open.stdout.setEncoding("utf8"), "data", { signal: t.signal }),
      exited.then(([code, signal]) => { throw new Error(`fabric open exited before readiness (${code ?? signal})`); }),
    ]);
    const page = new URL(line.trim());
    assert.match(await (await fetch(page)).text(), /Fabric browser guest/);
    const worker = await fetch(new URL("/disk-worker.js", page));
    assert.equal(worker.status, 200);
    assert.match(worker.headers.get("content-type"), /javascript/);
    const events = [];
    runInNewContext(await worker.text(), { self: { addEventListener: event => events.push(event) } });
    assert.deepEqual(events, ["install", "activate", "fetch"]);
    assert.equal((await fetch(new URL("/web/mf-manifest.json", page))).status, 200);
    const kernel = new Uint8Array(await (await fetch(new URL("/web/unkernel.wasm", page))).arrayBuffer());
    const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
    assert.equal(sha256(kernel), sha256(readFileSync(join(modules, "@fabric/cli/remote/node/unkernel.wasm"))));
  });
});
