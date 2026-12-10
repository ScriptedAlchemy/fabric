// The machine expose delegates local execution to the selected platform adapter.
import * as host from "#unkernel-fabric";
import { runCommand } from "./run.ts";
import type { KernelHandle, KernelSource } from "unkernel";
import type { BootOptions } from "./boot-options.ts";
import type { CpuOnlineResult } from "./cpu-online.ts";
import type { GuestRunOptions } from "./run.ts";

export const { capabilities, FabricUnavailableError, runLinuxImage, probeNativeJob, runNativeJob } = host;
export { encodeSnapshot, decodeSnapshot } from "../vendor/snapshot.mjs";
export { CpuOnlineError } from "./cpu-online.ts";

function localKernel(value: unknown): KernelSource | undefined {
  if ( value instanceof Uint8Array || value instanceof ArrayBuffer || value instanceof URL ||
    typeof value === "string" || value instanceof WebAssembly.Module ||
    (typeof Response === "function" && value instanceof Response)) return value;
}

/** Boot one local guest, with optional local CPU-online support. */
type BootedGuest = KernelHandle & { onlineCpu?: (cpu: number) => Promise<CpuOnlineResult> };

export function boot(options?: BootOptions): Promise<BootedGuest>;
export function boot(kernel: KernelSource, options?: BootOptions): Promise<BootedGuest>;
export async function boot(kernelOrOptions?: KernelSource | BootOptions, options?: BootOptions): Promise<BootedGuest> {
  let kernel = localKernel(kernelOrOptions);
  if (kernel === undefined) {
    // The overloaded call distinguishes kernel sources at runtime above, including structurally opaque Wasm modules.
    options = kernelOrOptions as BootOptions | undefined;
    kernel = options?.kernel;
  }
  options ??= {};
  options.signal?.throwIfAborted();
  return host.boot(kernel, options);
}

/** Run one command in a local guest that is stopped afterwards. */
export async function run(command: string, args?: readonly string[], options?: GuestRunOptions) {
  return runCommand(boot, host.hostName, command, args, options);
}

