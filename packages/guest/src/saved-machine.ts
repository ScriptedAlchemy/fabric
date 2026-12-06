import asset from "#unkernel-saved-state";
import { boot, decodeSnapshot } from "./machine.ts";
import type { BootOptions } from "./boot-options.ts";
import { readAsset } from "#unkernel-fabric";

export async function load({ signal }: Pick<BootOptions, "signal"> = {}) {
  return decodeSnapshot(await readAsset(asset, undefined, signal));
}

export async function resume(options: Omit<BootOptions, "onlineCpus" | "restore"> & { onlineCpus?: never } = {}) {
  return boot({ ...options, restore: await load(options) });
}
