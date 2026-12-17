import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createRsbuild } from "@rsbuild/core";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { RELEASE_NAME_PLACEHOLDER } from "@fabric/client/release/bytes";
import { sealRelease } from "@fabric/client/release/seal";
import { providerIdentity } from "@fabric/provider/provider-identity";

export async function buildPolicy(directory, publisher) {
  await mkdir(directory, { mode: 0o700 });
  const builder = await createRsbuild({ rsbuildConfig: {
    root: directory,
    server: { cors: { origin: [] } },
    performance: { printFileSize: false },
    source: { entry: {} },
    environments: { node: {
      plugins: [pluginModuleFederation({
        name: RELEASE_NAME_PLACEHOLDER, filename: "remoteEntry.js", manifest: true, dts: false,
        exposes: { "./checks": join(import.meta.dirname, "check-policy.mjs") },
      }, { environment: "node", target: "node" })],
      output: { target: "node", module: false, cleanDistPath: false, distPath: { root: directory } },
    } },
  } });
  await builder.build();
  const { digest } = await sealRelease(directory, {
    publisher, capabilities: { "repo.checks": { expose: "./checks", contract: 1 } }, kernels: [],
  });
  return { publisher, artifactManifest: digest };
}

if (import.meta.main) {
  const out = process.argv[2];
  if (!out || process.argv.length !== 3) throw new Error("Pass a new release directory.");
  const { id } = await providerIdentity();
  console.log(JSON.stringify(await buildPolicy(resolve(out), id)));
}
