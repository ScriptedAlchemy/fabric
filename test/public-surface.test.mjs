import "./private-home.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { federationDirectory, needsFederationBuild } from "./built-checkout.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const lab = resolve(root, "lab");
const inLab = path => path === lab || path.startsWith(lab + sep);

function sourceFiles(directory, all = false) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { recursive: true, withFileTypes: true }).flatMap(entry => {
    if (!entry.isFile() || (!all && !/\.(?:cjs|js|mjs|ts|tsx)$/.test(entry.name))) return [];
    return [resolve(entry.parentPath, entry.name)];
  });
}

function checkExpose(expose, origin) {
  assert.notEqual(expose.path, "./cluster", `${origin} exposes the quarantined cluster runtime`);
  assert.notEqual(expose.path, "./memory", `${origin} exposes host-to-host region lending`);
  for (const retired of ["./compute", "./provider", "./workspace", "./ownershipModel", "./persistentOwnershipModel"]) {
    assert.notEqual(expose.path, retired, `${origin} exposes retired ${retired}`);
  }
  if (expose.file) assert.ok(!inLab(resolve(root, expose.file)), `${origin} exposes ${expose.path} from ${expose.file}`);
}

test("retired execution APIs and their source modules stay removed", async () => {
  const client = await import("@fabric/client");
  for (const name of ["connect", "createComputePool", "runIndependent", "selectProviders", "openWorkspace", "ComputeError", "FabricUnavailableError"]) {
    assert.equal(Object.hasOwn(client, name), false, `The client still exports ${name}`);
  }
  const provider = await import("@fabric/provider");
  assert.equal(Object.hasOwn(provider, "createComputeServer"), false);
  assert.equal(typeof provider.createJobServer, "function");
  assert.equal(Object.hasOwn(client, "createWorkspaceClient"), false);
  assert.equal(typeof (await import("@fabric/client/peer-jobs")).PeerJobClient, "function");

  const retired = {
    client: ["connect", "batch", "compute-pool", "workspace-session", "select-providers", "job-options", "discovery", "errors",
      "workspace-client", "enrolled-guest"],
    provider: ["provider-http", "provider"],
    guest: ["ownership-model", "browser-ownership-model"],
  };
  for (const [name, modules] of Object.entries(retired)) {
    for (const module of modules) {
      assert.equal(existsSync(resolve(root, "packages", name, "src", `${module}.ts`)), false, `${name}/${module} source still exists`);
      await assert.rejects(import(`@fabric/${name}/${module}`), { code: "ERR_MODULE_NOT_FOUND" });
    }
  }
  for (const file of ["packages/client/src/exposes/compute-remote.ts", "native/ownership-model.h",
    "scripts/fabric-serve.mjs", "scripts/fabric-workspace.mjs", "scripts/compute-pool-consumer.mjs",
    "scripts/compute-pool-smoke.mjs", "scripts/bundle-fabric-memory.mjs", "demos/fabric/discover.mjs",
    "demos/fabric/worktree-trial.mjs"]) {
    assert.equal(existsSync(resolve(root, file)), false, `${file} is a retired implementation`);
  }
  const kernel = await import("@fabric/guest/kernel-info");
  for (const name of ["legacyPolicyStride", "fabricMemoryShape", "minimumFabricMemoryMiB", "residencyAbi"]) {
    assert.equal(Object.hasOwn(kernel, name), false, `The guest still exports ${name}`);
  }
});

test("public code never imports from the lab", () => {
  const offenders = [];
  for (const directory of ["scripts", "demos", "packages"]) {
    for (const file of sourceFiles(resolve(root, directory))) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g)) {
        const specifier = match[1].replace(/\?.*$/, "");
        if (!specifier.startsWith(".") && !specifier.startsWith("/")) continue;
        const target = specifier.startsWith("/") ? specifier : resolve(dirname(file), specifier);
        if (inLab(target)) offenders.push(`${file.slice(root.length)} imports ${specifier}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test("public kernel builds name no lab flavour or lab patch", () => {
  const labFlavour = /--(?:fabric-group|numa|numa-locality|numa-residency|numa-residency-memory64|numa-memory64)(?:\s|["'|)])/;
  for (const file of ["scripts/build-kernel.sh", "scripts/build-kernel-common.sh"]) {
    const path = resolve(root, file);
    const source = existsSync(path) ? readFileSync(path, "utf8") : "";
    assert.doesNotMatch(source, labFlavour, `${file} names a distributed-only kernel flavour`);
    assert.doesNotMatch(source, /lab\/kernel\/experiments/, `${file} applies a lab kernel patch`);
  }
});

test("public support directories name no machine model", () => {
  for (const directory of ["scripts", "packages"]) {
    for (const file of sourceFiles(resolve(root, directory), true)) {
      assert.doesNotMatch(readFileSync(file, "utf8"), /\b(?:spark|gx10|dgx)\b/i, file.slice(root.length));
    }
  }
});

test("public builds expose no cluster, memory or lab module", () => {
  const source = readFileSync(resolve(root, "rsbuild.config.mjs"), "utf8");
  assert.doesNotMatch(source, /\blab(?:Worker)?:\s*\{/);
  assert.doesNotMatch(source, /lab\/federation/);
  for (const match of source.matchAll(/["'](\.\/[^"']+)["']\s*:\s*["']([^"']+)["']/g)) {
    checkExpose({ path: match[1], file: match[2] }, "rsbuild.config.mjs");
  }
  if (needsFederationBuild) return;
  for (const remote of ["node", "web"]) {
    const stats = resolve(federationDirectory, remote, "mf-stats.json");
    const built = JSON.parse(readFileSync(stats, "utf8"));
    for (const expose of built.exposes) checkExpose(expose, stats.slice(root.length));
  }
});
