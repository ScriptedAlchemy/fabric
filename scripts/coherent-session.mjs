// Prove one coherent-memory SDK session on the hosts a Fabric home is provisioned with.
//   node scripts/coherent-session.mjs FABRIC_HOME [WORKING_MIB_PER_THREAD]
// Runs a program and a pinned import in the guest, then cancels a command, and prints what each reported.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRsbuild } from "@rsbuild/core";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { RELEASE_NAME_PLACEHOLDER } from "@fabric/client/release/bytes";
import { sealRelease } from "@fabric/client/release/seal";
import { createFabric } from "../packages/cli/src/sdk.ts";
import { CI } from "../test/fixtures/session-application-contract.mjs";

const [home, workingMiB = "8"] = process.argv.slice(2);
if (!home) throw new Error("usage: coherent-session.mjs FABRIC_HOME [WORKING_MIB_PER_THREAD]");
const started = performance.now();
const step = (name, detail) => console.log(JSON.stringify({ atMs: Math.round(performance.now() - started), step: name, ...detail }));
const release = await mkdtemp(join(home, "release-"));
try {
  const build = await createRsbuild({ rsbuildConfig: { logLevel: "error", source: { entry: {} }, environments: { node: {
    output: { target: "node", module: false, distPath: { root: release } },
    plugins: [pluginModuleFederation({ name: RELEASE_NAME_PLACEHOLDER, filename: "remoteEntry.js", manifest: true, dts: false,
      exposes: { "./ci": join(import.meta.dirname, "../test/fixtures/session-application.mjs") } }, { environment: "node", target: "node" })],
  } } } });
  await build.build();
  await writeFile(join(release, "label.txt"), "coherent asset");
  const publisher = `SHA256:${"a".repeat(64)}`;
  const { digest } = await sealRelease(release, { publisher, kernels: [],
    capabilities: { [CI.id]: { expose: "./ci", contract: CI.version, descriptor: CI.descriptor } } });
  const pin = { publisher, artifactManifest: digest };
  await using fabric = createFabric({ home, releases: { pins: [pin], directories: { [digest]: release } } });
  step("opening");
  await using session = await fabric.session({ memory: "coherent", onDiagnostic: (_, text) => process.stderr.write(text) });
  step("open", { workspace: session.workspace, members: session.members });
  const show = await session.run("sh", ["-c", "cat /proc/sys/kernel/random/boot_id; nproc; pwd"]);
  assert.equal(show.exitCode, 0, show.stderr);
  const [boot, cpus] = show.stdout.trim().split("\n");
  step("program", { boot, cpus });
  const last = String(Number(cpus) - 1);
  const probe = await session.run("coherent-guest-probe", ["0", last, workingMiB]);
  assert.equal(probe.exitCode, 0, probe.stderr);
  step("probe", { stdout: probe.stdout.trim() });
  assert.match(probe.stdout, new RegExp(`boot=${boot} `));
  const ci = await session.import(CI, { release: digest, configuration: { target: { branch: "coherent" } } });
  const identity = await ci.identity(null);
  assert.equal(identity.boot, boot);
  assert.equal(await ci.branch(null), "coherent");
  await ci.build("from the import");
  const output = await session.run("cat", ["output"]);
  assert.equal(output.stdout, "from the import");
  step("import", identity);
  const stop = new AbortController();
  const cancelled = session.run("sleep", ["60"], { signal: stop.signal });
  setTimeout(() => stop.abort(new Error("cancelled by the caller")), 500);
  await assert.rejects(cancelled, /cancelled by the caller/);
  step("cancelled");
  await ci.close();
  const report = await session.close();
  assert.equal(report.error, undefined);
  step("closed", { processes: report.records.length });
} finally {
  await rm(release, { recursive: true, force: true });
}
