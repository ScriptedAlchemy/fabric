import { distributedSnapshotError } from "./fabric/errors.mjs";
import asset from "#unkernel-saved-state";
import { boot, decodeSnapshot } from "./machine.mjs";
import { readAsset } from "#unkernel-fabric";

export async function load() {
  return decodeSnapshot(await readAsset(asset));
}

export async function resume(options = {}) {
  if (options.fabric) throw distributedSnapshotError();
  return boot({ ...options, restore: await load() });
}
