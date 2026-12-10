import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkoutRoot, federationDirectory, federationInputs, federationStamp, federationStatus } from "./federation-inputs.mjs";

if (process.argv.includes("--when-built")) {
  if (await federationStatus() !== "stale") process.exit(0);
  console.log("Rebuilding the stale federation build.");
}

const stamp = join(federationDirectory, federationStamp);
rmSync(stamp, { force: true });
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
writeFileSync(outputStamp, before.digest + "\n");
