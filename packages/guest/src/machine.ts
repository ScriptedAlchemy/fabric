// The machine expose delegates local execution to the selected platform adapter.
import * as host from "#unkernel-fabric";
import { runCommand } from "./run.ts";
import type { GuestRunOptions } from "./run.ts";

export const boot: typeof import("./node.ts").boot = host.boot;
export const { capabilities, FabricUnavailableError, runLinuxImage, probeNativeJob, runNativeJob } = host;
export { encodeSnapshot, decodeSnapshot } from "../vendor/snapshot.mjs";
export { CpuOnlineError } from "./cpu-online.ts";

/** Run one command in a local guest that is stopped afterwards. */
export async function run(command: string, args?: readonly string[], options?: GuestRunOptions) {
  return runCommand(boot, host.hostName, command, args, options);
}

