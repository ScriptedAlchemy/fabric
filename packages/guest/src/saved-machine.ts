import asset from "#unkernel-saved-state";
import { boot, decodeSnapshot } from "./machine.ts";
import type { BootOptions } from "./contract-pending.ts";
import { readAsset } from "#unkernel-fabric";

export async function load() {
  return decodeSnapshot(await readAsset(asset));
}

export async function resume(options: Omit<BootOptions, "onlineCpus" | "restore"> & { onlineCpus?: never } = {}) {
  return boot({ ...options, restore: await load() });
}
