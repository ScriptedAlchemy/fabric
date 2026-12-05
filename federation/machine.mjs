// The federated local machine and its authenticated one-host provider clients.
import * as host from "#unkernel-fabric";
import { ComputeError, connect } from "./fabric/client.mjs";
import { runCommand } from "./fabric/run.mjs";

export const { FabricUnavailableError, runLinuxImage, probeNativeJob, runNativeJob } = host;
export { encodeSnapshot, decodeSnapshot } from "unkernel";
export { ComputeError, connect };
export { CpuOnlineError } from "./fabric/cpu-online.mjs";
export { createComputePool } from "./compute-pool.mjs";
export { runIndependent } from "./fabric/batch.mjs";

function checkLocalOptions(options) {
  if (options?.execution === "hardware") {
    throw new FabricUnavailableError("native-linux-image", "use runLinuxImage() to boot a native Linux image");
  }
  if (options?.fabric !== undefined || options?.cluster !== undefined) {
    throw new FabricUnavailableError("single-host", "multi-host guests are quarantined under lab/");
  }
  for (const name of ["transport", "primaryCpus", "members", "reserve", "residencyAffinity", "numa", "modelTransferFrom"]) {
    if (options?.[name] !== undefined) throw new TypeError(`${name} is not a local guest option`);
  }
}

function isKernel(value) {
  return value instanceof Uint8Array || value instanceof ArrayBuffer || value instanceof URL ||
    typeof value === "string" || value instanceof WebAssembly.Module ||
    (typeof Response === "function" && value instanceof Response);
}

/** Boot one local guest, with optional local CPU-online support. */
export async function boot(kernel, options) {
  checkLocalOptions(options);
  if (!isKernel(kernel)) {
    checkLocalOptions(kernel);
    [kernel, options] = [kernel?.kernel, kernel];
  }
  options ??= {};
  if (__UNKERNEL_USER_PAGE_GRANTS__) {
    if (typeof options.userPageGrant !== "function") throw new TypeError("This kernel requires a userPageGrant callback");
    const { createKernelOn } = await import("../third_party/unkernel/js/core/instance.ts");
    const image = kernel ?? await host.readAsset("unkernel.wasm");
    return createKernelOn({ defaultKernel: () => image }, { ...options, kernel: image });
  }
  if (options.userPageGrant) throw new FabricUnavailableError("user-page-grants", "choose a remote built with user-page grant checks");
  return host.boot(kernel, options);
}

/** Run one command in a local guest that is stopped afterwards. */
export async function run(command, args, options) {
  checkLocalOptions(options);
  return runCommand(boot, host.hostName, command, args, options);
}

/** Local memory, CPU and addressing capabilities. */
export function capabilities(options) {
  return host.capabilities(options);
}
