import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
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
    ["node", ["./filesystem", "./machine", "./run", "./sharedMemory"]],
  ] as const) {
    const manifest = JSON.parse(await readFile(join(path, target, "mf-manifest.json"), "utf8"));
    assert.deepEqual(manifest.exposes.map((expose: { path: string }) => expose.path).sort(), exposes);
  }
});
