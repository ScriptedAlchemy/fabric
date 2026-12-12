import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { checkoutRoot, federationInputs, federationStamp, federationStatus } from "./federation-inputs.mjs";

if (process.argv.includes("--when-built")) {
  if (await federationStatus() !== "stale") process.exit(0);
  console.log("Rebuilding the stale federation build.");
}

const before = await federationInputs();
const outputStamp = join(before.directory, federationStamp);
rmSync(outputStamp, { force: true });
const command = join(checkoutRoot, "node_modules/@rsbuild/core/bin/rsbuild.js");
const { status, error, signal } = spawnSync(process.execPath, [command, "build"], { cwd: checkoutRoot, stdio: "inherit" });
if (error) throw error;
if (signal) throw new Error(`Federation build exited on ${signal}`);
if (status !== 0) process.exit(status ?? 1);

const after = await federationInputs();
if (before.digest !== after.digest || before.directory !== after.directory) {
  throw new Error("Federation inputs changed during the build. Run npm run build:federation again.");
}
// The remote's declarations are published by this build; syncing them is what lets an editor, an indexer and the
// Rstest project resolve unkernel_remote/* from real files. Every federation build refreshes them, including the
// one npm test runs for a stale build.
// Only a build that published declarations has anything to sync, so a checkout without a Node remote, such as a
// test fixture, never loads the sync or its dependencies.
const manifest = join(after.directory, "node/mf-manifest.json");
const published = await readFile(manifest, "utf8").then(text => JSON.parse(text).metaData?.types?.zip, () => undefined);
// The declarations are written by a plugin of the build, so wait a little for the archive the manifest names.
const archive = published && join(after.directory, "node", published);
for (let waited = 0; archive && waited < 30_000; waited += 500) {
  if (await readFile(archive).then(() => true, () => false)) break;
  await new Promise(resolve => setTimeout(resolve, 500));
}
if (archive && await readFile(archive).then(() => true, () => false)) {
  const { syncRemoteTypes } = await import("./sync-remote-types.mjs");
  // A failed sync leaves an editor without the remote's types. It does not make the build's output wrong.
  await syncRemoteTypes(after.directory).then(
    directory => console.log(`Remote declarations in ${directory}`),
    error => console.warn(`Remote declarations were not synced: ${error.message}`));
} else if (published) {
  console.warn(`Remote declarations were not synced: the build wrote no ${published}`);
}
writeFileSync(outputStamp, before.digest + "\n");
