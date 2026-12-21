import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("tests check the federation build through the shared helper", () => {
  const root = new URL("../", import.meta.url);
  const files = globSync(["test/**/*", "packages/*/test/**/*"], {
    cwd: root, exclude: ["test/rstest/**", "test/built-checkout.mjs"],
  }).filter(file => statSync(new URL(file, root)).isFile());
  assert.ok(files.length > 50, "found checkout tests");
  const manifest = ["dist", "node", "mf-manifest.json"].join("/");
  const probes = files.filter(file => readFileSync(new URL(file, root)).includes(manifest)).sort();
  assert.deepEqual(probes, [], "Import needsFederationBuild from test/built-checkout.mjs to check the federation build.");
});

function checkout(t, files = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "fabric-build-env-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, content = "") => {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  for (const file of ["package-lock.json", "scripts/build-sdk.mjs", "scripts/production-shared.mjs",
    "third_party/unkernel/package.json", "third_party/unkernel/build.config.ts", "third_party/unkernel/tsconfig.json",
    "node_modules/unkernel/package.json", "build/unkernel.wasm", "build/unkernel-memory64.wasm"]) write(file);
  write("package.json", JSON.stringify({ type: "module" }));
  write("packages/probe/src/index.js", "console.log('fixture');\n");
  for (const directory of ["packages/guest/vendor", "third_party/unkernel/js", "node_modules/unkernel/dist", "node_modules/@rsbuild"]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  symlinkSync(fileURLToPath(new URL("../node_modules/adm-zip", import.meta.url)), join(root, "node_modules/adm-zip"), "dir");
  symlinkSync(fileURLToPath(new URL("../node_modules/@rsbuild/core", import.meta.url)), join(root, "node_modules/@rsbuild/core"), "dir");
  for (const file of ["scripts/federation-inputs.mjs", "scripts/build-federation.mjs", "scripts/build-native.mjs", "scripts/test.mjs",
    "packages/cli/src/release-packages.ts", "scripts/pack.mjs", "scripts/native-assets.mjs", "scripts/package-scope.mjs", "scripts/native-image-check.mjs",
    "test/built-checkout.mjs", "test/native-image-check.mjs", "test/private-home.mjs", "packages/guest/src/native-image.ts"]) {
    write(file);
    copyFileSync(new URL(`../${file}`, import.meta.url), join(root, file));
  }
  write("rsbuild.config.mjs", `
    import { mkdirSync, writeFileSync } from "node:fs";
    import { dirname, join } from "node:path";
    import { federationStamp } from "./scripts/federation-inputs.mjs";
    const directory = process.env.UNKERNEL_BUILD_DIR ?? "dist";
    export default {
      source: { entry: { index: "./packages/probe/src/index.js" } },
      output: { distPath: { root: directory } },
      plugins: [{ name: "fixture-outputs-" + federationStamp, setup(api) {
        api.onAfterBuild(() => {
          for (const file of ["node/mf-manifest.json", "web/mf-manifest.json", "client/index.html"]) {
            const path = join(directory, file);
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, "{}");
          }
          if (process.env.FABRIC_TEST_CHANGE_OUTPUT) writeFileSync(".env", "UNKERNEL_BUILD_DIR=changed-output\\n");
        });
      } }],
    };
  `);
  for (const [file, content] of Object.entries(files)) write(file, content);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !name.startsWith("UNKERNEL_") && !name.startsWith("PUBLIC_") &&
    !["NODE_ENV", "NODE_TEST_CONTEXT", "FABRIC_NATIVE_IMAGE_DIR", "FABRIC_PEER_SANITIZER"].includes(name)));
  const run = (args, options = {}) => spawnSync(process.execPath, args, {
    cwd: options.cwd ?? root, env: { ...env, NODE_ENV: "production", ...options.env }, encoding: "utf8",
  });
  const evaluate = (body, options) => run(["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { mkdirSync, rmSync, writeFileSync } from "node:fs";
    import { dirname, join } from "node:path";
    import { federationDirectory, federationInputs, federationStamp, federationStatus } from "./scripts/federation-inputs.mjs";
    ${body}
  `], options);
  return { root, write, run, evaluate };
}

function passed(result) {
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

test("freshness and the checkout guard follow current, stale and missing .env outputs", t => {
  const fixture = checkout(t, { ".env": "UNKERNEL_BUILD_DIR=custom-output\n" });
  passed(fixture.evaluate(`
    assert.equal(federationDirectory, join(process.cwd(), "custom-output"));
    const before = await federationInputs();
    assert.equal(before.directory, federationDirectory);
    for (const file of ["node/mf-manifest.json", "web/mf-manifest.json", "client/index.html"]) {
      const path = join(federationDirectory, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "{}");
    }
    writeFileSync(join(federationDirectory, federationStamp), before.digest);
    assert.equal(await federationStatus(), "current");
    const built = await import("./test/built-checkout.mjs?current");
    assert.equal(built.federationDirectory, federationDirectory);
    assert.equal(built.needsFederationBuild, false);
    writeFileSync("packages/probe/src/index.js", "console.log('changed');");
    assert.equal(await federationStatus(), "stale");
    await assert.rejects(import("./test/built-checkout.mjs?stale"), {
      message: "Stale federation build at " + federationDirectory + ". Run npm run build to refresh it.",
    });
    rmSync(federationDirectory, { recursive: true });
    rmSync("build", { recursive: true });
    assert.equal(await federationStatus(), "missing");
    const missing = await import("./test/built-checkout.mjs?missing");
    assert.match(missing.needsFederationBuild, /needs a built checkout/);
    assert.equal(process.env.UNKERNEL_BUILD_DIR, undefined);
  `));
});

test("absolute and trailing-slash .env directories point the builder and guard at the same outputs", t => {
  const fixture = checkout(t);
  for (const [value, name] of [[join(fixture.root, "absolute-output"), "absolute-output"], ["relative-output/", "relative-output"]]) {
    fixture.write(".env", `UNKERNEL_BUILD_DIR=${value}\n`);
    passed(fixture.run(["scripts/build-federation.mjs"]));
    passed(fixture.evaluate(`
      const expected = join(process.cwd(), ${JSON.stringify(name)});
      assert.equal(federationDirectory, expected);
      assert.equal((await federationInputs()).directory, expected);
      assert.equal(await federationStatus(), "current");
      assert.equal((await import("./test/built-checkout.mjs")).federationDirectory, expected);
    `));
  }
});

test("the Node test runner passes a configured checkout path to consumers that read the shell environment", t => {
  const fixture = checkout(t, { ".env": "UNKERNEL_BUILD_DIR=custom-output/\n" });
  fixture.write("test/checkout-consumer.test.mjs", `
    import assert from "node:assert/strict";
    import { join, resolve } from "node:path";
    import test from "node:test";
    import { federationDirectory, needsFederationBuild } from "./built-checkout.mjs";
    test("checkout CLI receives the path checked by the build guard", () => {
      assert.equal(needsFederationBuild, false);
      assert.equal(resolve(process.env.UNKERNEL_BUILD_DIR), join(process.cwd(), "custom-output"));
      assert.equal(resolve(process.env.UNKERNEL_BUILD_DIR), federationDirectory);
    });
  `);
  passed(fixture.run(["scripts/build-federation.mjs"]));
  const result = fixture.run(["scripts/test.mjs", "test/checkout-consumer.test.mjs"]);
  passed(result);
  assert.match(result.stdout, /checkout CLI receives the path checked by the build guard/);
});

test("the checkout packer takes CLI assets from the configured output directory", t => {
  const fixture = checkout(t, { ".env": "UNKERNEL_BUILD_DIR=custom-output/\n" });
  for (const name of ["contract", "guest", "peer", "client", "application", "provider", "bench", "cli"]) {
    fixture.write(`packages/${name}/package.json`, "{}");
  }
  fixture.write("packages/cli/dist/cli/main.mjs");
  const result = fixture.run(["scripts/pack.mjs"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing custom-output\/node\/mf-manifest\.json/);
});

test("build locations retain Rsbuild env precedence, shell overrides and fresh input reads", t => {
  const fixture = checkout(t);
  passed(fixture.evaluate(`assert.equal(federationDirectory, join(process.cwd(), "dist"));`));
  for (const [file, value] of [[".env", "base"], [".env.local", "local"], [".env.production", "production"], [".env.production.local", "production-local"]]) {
    fixture.write(file, `UNKERNEL_BUILD_DIR=${value}\nPUBLIC_BUILD_VALUE=${value}\n`);
  }
  passed(fixture.evaluate(`
    assert.equal(federationDirectory, join(process.cwd(), "production-local"));
    const before = await federationInputs();
    writeFileSync(".env.production.local", "UNKERNEL_BUILD_DIR=next-output\\nPUBLIC_BUILD_VALUE=changed\\n");
    const after = await federationInputs();
    assert.equal(after.directory, join(process.cwd(), "next-output"));
    assert.notEqual(before.digest, after.digest);
    assert.equal(process.env.UNKERNEL_BUILD_DIR, undefined);
    assert.equal(process.env.PUBLIC_BUILD_VALUE, undefined);
  `));
  passed(fixture.evaluate(`
    assert.equal(federationDirectory, join(process.cwd(), "shell-output"));
    assert.equal((await federationInputs()).directory, federationDirectory);
    assert.equal(process.env.UNKERNEL_BUILD_DIR, "shell-output");
  `, { env: { UNKERNEL_BUILD_DIR: "shell-output" } }));
});

test("the conditional builder skips missing outputs and rebuilds stale .env outputs", t => {
  const fixture = checkout(t, { ".env": "UNKERNEL_BUILD_DIR=custom-output\n" });
  passed(fixture.run(["scripts/build-federation.mjs", "--when-built"]));
  assert.equal(existsSync(join(fixture.root, "custom-output")), false);
  passed(fixture.run(["scripts/build-federation.mjs"]));
  passed(fixture.evaluate(`assert.equal(await federationStatus(), "current");`));
  fixture.write("packages/probe/src/index.js", "console.log('changed');\n");
  const rebuilt = fixture.run(["scripts/build-federation.mjs", "--when-built"]);
  passed(rebuilt);
  assert.match(rebuilt.stdout, /Rebuilding the stale federation build/);
  passed(fixture.evaluate(`assert.equal(await federationStatus(), "current");`));
});

test("a build refuses to stamp output when .env changes its directory during the build", t => {
  const fixture = checkout(t, { ".env": "UNKERNEL_BUILD_DIR=custom-output\n" });
  const result = fixture.run(["scripts/build-federation.mjs"], { env: { FABRIC_TEST_CHANGE_OUTPUT: "1" } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Federation inputs changed during the build/);
  assert.equal(existsSync(join(fixture.root, "custom-output", ".fabric-inputs")), false);
});

test("native builds use the configured directory while explicit paths remain cwd-relative", t => {
  const fixture = checkout(t, { ".env": "UNKERNEL_BUILD_DIR=custom-output\n" });
  passed(fixture.run(["scripts/build-native.mjs", "--when-built"]));
  fixture.write("scripts/build-span.mjs", "console.log(JSON.stringify({ directory: process.argv[2] })); process.exit(37);\n");
  fixture.write("custom-output/node/mf-manifest.json", "{}");
  let result = fixture.run(["scripts/build-native.mjs", "--when-built"]);
  assert.notEqual(result.status, 0);
  assert.equal(JSON.parse(result.stdout.trim()).directory, join(fixture.root, "custom-output"));
  fixture.write("elsewhere/explicit/node/mf-manifest.json", "{}");
  result = fixture.run([join(fixture.root, "scripts/build-native.mjs"), "explicit"], { cwd: join(fixture.root, "elsewhere") });
  assert.notEqual(result.status, 0);
  assert.equal(JSON.parse(result.stdout.trim()).directory, join(fixture.root, "elsewhere/explicit"));
});

function rstestCheckout(t, files) {
  const fixture = checkout(t, files);
  for (const name of ["@fabric", "@module-federation", "@rstest"]) {
    symlinkSync(fileURLToPath(new URL(`../node_modules/${name}`, import.meta.url)), join(fixture.root, "node_modules", name), "dir");
  }
  for (const file of ["rstest.config.mjs", "test/rstest/setup-federation.mjs"]) {
    fixture.write(file);
    copyFileSync(new URL(`../${file}`, import.meta.url), join(fixture.root, file));
  }
  fixture.write("demos/consumer/chromium.mjs", "export const launchChromium = async () => undefined;\n");
  fixture.write("packages/client/src/node-remotes.ts");
  fixture.write("elsewhere/kernel.wasm");
  const configured = (env, body) => fixture.run(["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    const { default: configure } = await import("./rstest.config.mjs");
    const { projects } = await configure();
    const skip = JSON.parse(projects.find(project => project.name === "browser").source.define.__FABRIC_RSTEST_BROWSER_SKIP__);
    const missing = "needs a built Wasm kernel";
    const shell = ${JSON.stringify(env.UNKERNEL_KERNEL_FILE)};
    ${body}
  `], { env });
  const setUp = (env, body) => fixture.run(["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { existsSync } from "node:fs";
    import { join } from "node:path";
    globalThis.__FABRIC_RSTEST_DIRECTORY__ = join(process.cwd(), "rstest-output");
    const shell = ${JSON.stringify(env.UNKERNEL_KERNEL_FILE)};
    const { default: setup } = await import("./test/rstest/setup-federation.mjs");
    ${body}
  `], { env });
  return { ...fixture, configured, setUp };
}

test("Rstest finds a kernel named only by .env, lets the shell override it and reports a missing one", t => {
  const named = (file) => `UNKERNEL_KERNEL_FILE=${file}\n`;
  const present = rstestCheckout(t, { ".env": named("elsewhere/kernel.wasm") });
  passed(present.configured({}, `
    assert.notEqual(skip, missing);
    assert.equal(process.env.UNKERNEL_KERNEL_FILE, shell);
  `));
  // A shell value wins over .env in both directions.
  passed(present.configured({ UNKERNEL_KERNEL_FILE: "nowhere/kernel.wasm" }, `assert.equal(skip, missing);`));
  const absent = rstestCheckout(t, { ".env": named("nowhere/kernel.wasm") });
  passed(absent.configured({}, `assert.equal(skip, missing);`));
  passed(absent.configured({ UNKERNEL_KERNEL_FILE: "elsewhere/kernel.wasm" }, `assert.notEqual(skip, missing);`));
  const none = rstestCheckout(t);
  rmSync(join(none.root, "build"), { recursive: true });
  passed(none.configured({}, `assert.equal(skip, missing);`));
  // The default kernel and a mode-specific .env file keep Rsbuild's precedence.
  const mode = rstestCheckout(t, { ".env": named("nowhere/kernel.wasm"), ".env.production": named("elsewhere/kernel.wasm") });
  passed(mode.configured({}, `assert.notEqual(skip, missing);`));
});

test("Rstest setup builds for a kernel named only by .env and stays out of the way without one", t => {
  const attempt = `
    await assert.rejects(setup(), error => {
      assert.match(error.message, /build:federation/);
      return true;
    });
    assert.equal(existsSync(__FABRIC_RSTEST_DIRECTORY__), false);
    assert.equal(process.env.UNKERNEL_KERNEL_FILE, shell);
  `;
  const skipped = `
    assert.equal(await setup(), undefined);
    assert.equal(existsSync(__FABRIC_RSTEST_DIRECTORY__), false);
    assert.equal(process.env.FABRIC_RSTEST_DIRECTORY, undefined);
  `;
  const present = rstestCheckout(t, { ".env": "UNKERNEL_KERNEL_FILE=elsewhere/kernel.wasm\n" });
  passed(present.setUp({}, attempt));
  passed(present.setUp({ UNKERNEL_KERNEL_FILE: "nowhere/kernel.wasm" }, skipped));
  const absent = rstestCheckout(t, { ".env": "UNKERNEL_KERNEL_FILE=nowhere/kernel.wasm\n" });
  passed(absent.setUp({}, skipped));
  passed(absent.setUp({ UNKERNEL_KERNEL_FILE: "elsewhere/kernel.wasm" }, attempt));
  const none = rstestCheckout(t);
  rmSync(join(none.root, "build"), { recursive: true });
  passed(none.setUp({}, skipped));
});
