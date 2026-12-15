import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { consumeTypes } from "@module-federation/dts-plugin/core";
import { test } from "@rstest/core";
import { skipReason } from "../capability-test.ts";
import { builtNativeAddons, kernelMissing, remoteBuild } from "./build.ts";
import { checkMachine } from "./machine-node.ts";

test.skipIf(Boolean(kernelMissing))("boots and runs the bundled Node guest from the HTTP remote", skipReason(kernelMissing), async () => {
  const build = remoteBuild();
  const { smpAsset, ranLarge } = await checkMachine(build.http, () => import("unkernel_remote/machine"));
  const fetched = await build.requests();
  for (const asset of ["mf-manifest.json", "remoteEntry.js", smpAsset, ...(ranLarge ? ["unkernel-memory64.wasm"] : [])]) {
    assert.ok(fetched.includes(`/node/${asset}`), `the Node remote fetched ${asset}`);
  }
});

test.skipIf(Boolean(kernelMissing))("bundles the public exposes and places addons only in the native target", skipReason(kernelMissing), async () => {
  const { path } = remoteBuild();
  const before = await readFile(join(path, "addons-before-native.json"), "utf8");
  assert.deepEqual(JSON.parse(before), [], "Rsbuild output must stay free of native code");
  const native = await builtNativeAddons(path);
  assert.ok(native.every(file => file.startsWith(`node/native/${process.platform}-${process.arch}/`)), native.join());
  for (const [target, exposes] of [
    ["web", ["./filesystem", "./machine"]],
    ["node", ["./control", "./filesystem", "./machine", "./run", "./sharedMemory", "./span"]],
  ] as const) {
    const manifest = JSON.parse(await readFile(join(path, target, "mf-manifest.json"), "utf8"));
    assert.deepEqual(manifest.exposes.map((expose: { path: string }) => expose.path).sort(), exposes);
  }
  // A program that opens a span submits with an enrollment. It loads none of the provider's server code.
  const node = JSON.parse(await readFile(join(path, "node/mf-manifest.json"), "utf8"));
  const span = node.exposes.find((expose: { path: string }) => expose.path === "./span");
  const code = (await Promise.all(span.assets.js.sync.map((file: string) => readFile(join(path, "node", file), "utf8")))).join("\n");
  // One message from the enrollment client the expose needs, and one from each provider server module it must not load.
  assert.ok(code.includes("Local TLS identity does not match enrollment"));
  for (const [module, text] of [["job-server", "A guest mount needs a grant from the exporting provider"],
    ["membership-service", "A member TLS certificate is required"], ["membership-store", "A current invite for this fabric is required"],
    ["file-exports", "Export a directory by its absolute path"]] as const) {
    assert.ok(!code.includes(text), `the span expose loads ${module}`);
  }
});

test.skipIf(Boolean(kernelMissing))("type-checks the Federation tests against the built Node remote", skipReason(kernelMissing), async () => {
  const root = process.cwd();
  const cache = join(root, "node_modules/.cache");
  await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(join(cache, "fabric-rstest-types-"));
  try {
    const { path, http, requests } = remoteBuild();
    const { metaData, exposes } = JSON.parse(await readFile(join(path, "node/mf-manifest.json"), "utf8"));
    const zip = new URL(metaData.types.zip, http);
    const api = new URL(metaData.types.api, http);
    await consumeTypes({ host: {
      context: directory,
      moduleFederationConfig: { name: "fabric_rstest" },
      remoteTypeUrls: { unkernel_remote: { alias: "unkernel_remote", zip: zip.href, api: api.href } },
      consumeAPITypes: true,
    } });
    const fetched = await requests();
    assert.ok(fetched.includes(zip.pathname));
    assert.ok(fetched.includes(api.pathname));
    for (const { path: expose } of exposes) {
      const declaration = await readFile(join(directory, "@mf-types/unkernel_remote", expose + ".d.ts"), "utf8");
      assert.match(declaration, /export \* from /);
    }
    const project = join(directory, "tsconfig.json");
    await writeFile(project, JSON.stringify({
      extends: join(root, "test/rstest/tsconfig.json"),
      compilerOptions: { paths: { "unkernel_remote/*": ["./@mf-types/unkernel_remote/*"] } },
    }));
    const tsc = fileURLToPath(new URL("bin/tsc", import.meta.resolve("typescript/package.json")));
    execFileSync(process.execPath, [tsc, "-p", project], { stdio: "inherit" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
