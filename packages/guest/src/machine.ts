// The machine expose delegates local execution to the selected platform adapter.
import * as host from "#unkernel-fabric";
import { runCommand } from "./run.ts";
import { isRecord } from "@fabric/contract/wire";
import type { KernelHandle, KernelSource } from "unkernel";
import type { BootOptions } from "./boot-options.ts";
import type { CpuOnlineResult } from "./cpu-online.ts";
import type { GuestRunOptions } from "./run.ts";

export const { FabricUnavailableError, runLinuxImage, probeNativeJob, runNativeJob } = host;
export { encodeSnapshot, decodeSnapshot } from "unkernel";
export { CpuOnlineError } from "./cpu-online.ts";

function checkLocalOptions(value: unknown) {
  const options = isRecord(value) ? value : undefined;
  if (options?.execution === "hardware") {
    throw new FabricUnavailableError("native-linux-image", "use runLinuxImage() to boot a native Linux image");
  }
  if (options?.fabric !== undefined || options?.cluster !== undefined) {
    throw new FabricUnavailableError("single-host", "a guest runs on one host");
  }
  for (const name of ["transport", "primaryCpus", "members", "reserve", "residencyAffinity", "numa", "modelTransferFrom"]) {
    if (options?.[name] !== undefined) throw new TypeError(`${name} is not a local guest option`);
  }
}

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
  checkLocalOptions(options);
  if (kernel === undefined) {
    checkLocalOptions(kernelOrOptions);
    // The overloaded call distinguishes kernel sources at runtime above, including structurally opaque Wasm modules.
    options = kernelOrOptions as BootOptions | undefined;
    kernel = options?.kernel;
  }
  options ??= {};
  options.signal?.throwIfAborted();
  if (__UNKERNEL_USER_PAGE_GRANTS__) {
    if (typeof options.userPageGrant !== "function") throw new TypeError("This kernel requires a userPageGrant callback");
    const { createKernelOn } = await import("#unkernel-inline");
    const image = kernel ?? await host.readAsset("unkernel.wasm", undefined, options.signal);
    options.signal?.throwIfAborted();
    return createKernelOn({ defaultKernel: () => image }, { ...options, kernel: image });
  }
  if (options.userPageGrant) throw new FabricUnavailableError("user-page-grants", "choose a remote built with user-page grant checks");
  return host.boot(kernel, options);
}

/** Run one command in a local guest that is stopped afterwards. */
export async function run(command: string, args?: readonly string[], options?: GuestRunOptions) {
  checkLocalOptions(options);
  return runCommand(boot, host.hostName, command, args, options);
}

/** Local memory, CPU and addressing capabilities. */
export function capabilities(options?: unknown) {
  return host.capabilities(options);
}

