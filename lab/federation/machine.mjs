// The federated machine. A host imports it with the standard runtime:
//   const { run } = await federation.loadRemote("unkernel_remote/machine");
//   const { stdout, placement } = await run("uname", ["-m"]);
// The remote reads its kernel, worker and native artifacts relative to the
// manifest it was loaded from.
//   run(command, args, options)   one command on a guest released afterwards
//   connect(url, { token })       the same run() on an execution provider
//   boot(options) / join(options) persistent guests; `fabric` spans two hosts
import * as host from "#unkernel-fabric";
import { ComputeError, connect } from "../../federation/fabric/client.mjs";
import { runCommand } from "./fabric/run.mjs";

export const { FabricUnavailableError, runLinuxImage } = host;
export { encodeSnapshot, decodeSnapshot } from "unkernel";
export { ComputeError, connect };
export { CpuOnlineError } from "../../federation/fabric/cpu-online.mjs";
export { createComputePool } from "../../federation/compute-pool.mjs";
export { runIndependent } from "../../federation/fabric/batch.mjs";

function checkExecution(options) {
  if (options?.execution === "hardware" || options?.fabric?.execution === "hardware") {
    throw new FabricUnavailableError("native-linux-image", "use runLinuxImage() to boot a native Linux image");
  }
}

function isKernel(value) {
  return value instanceof Uint8Array || value instanceof ArrayBuffer || value instanceof URL ||
    typeof value === "string" || value instanceof WebAssembly.Module ||
    (typeof Response === "function" && value instanceof Response);
}

/**
 * boot(options) or boot(kernel, options).
 *   options.fabric = { role: "primary", transport, policy, ... } boots one
 *   guest whose vCPUs and RAM span this host and a secondary that called join().
 *   options.cpus / options.onlineCpus (one host only): `cpus` present, of which
 *   `onlineCpus` start online; vm.onlineCpu(n) brings CPU n online later on a
 *   kernel built with scripts/build-kernel.sh --cpu-online, else rejects with
 *   CpuOnlineError (code "unsupported"). CPUs are never removed.
 */
export async function boot(kernel, options) {
  checkExecution(options);
  if (!isKernel(kernel)) {
    checkExecution(kernel);
    [kernel, options] = [kernel?.kernel, kernel];
  }
  options ??= {};
  if (__UNKERNEL_USER_PAGE_GRANTS__) {
    if (options.fabric) throw new FabricUnavailableError("user-page-grants", "the software pager covers one inline guest CPU");
    if (typeof options.userPageGrant !== "function") throw new TypeError("This kernel requires a userPageGrant callback");
    const { createKernelOn } = await import("../../third_party/unkernel/js/core/instance.ts");
    const image = kernel ?? await host.readAsset("unkernel.wasm");
    return createKernelOn({ defaultKernel: () => image }, { ...options, kernel: image });
  }
  if (options.userPageGrant) throw new FabricUnavailableError("user-page-grants", "choose a remote built with user-page grant checks");
  if (!options.fabric) return host.boot(kernel, options);
  if (options.onlineCpus !== undefined) throw new FabricUnavailableError("late-cpu-online", "onlineCpus applies to a guest on one host");
  if ((options.fabric.role ?? "primary") !== "primary") throw new RangeError("boot() starts the primary; call join() on the secondary");
  return host.bootFabric(kernel, options);
}

/**
 * Run one command on a guest that exists only for it, here. With
 * `options.fabric` the guest spans this host and a joined secondary. The guest
 * is stopped on success, failure and `signal` abort. The result carries
 * stdout, stderr, exitCode, timing and `placement` (hosts, vCPUs, transport).
 */
export async function run(command, args, options) {
  checkExecution(options);
  return runCommand(boot, host.hostName, command, args, options);
}

/** Contribute this host's vCPUs and pages to a guest booted by a primary. */
export async function join(options = {}) {
  checkExecution(options);
  if (!options.fabric) throw new TypeError("join() needs fabric options");
  return host.joinFabric(options.kernel, options);
}

/** What this host can contribute: userfaultfd, LZ4, Metal, RDMA, address limits. */
export function capabilities(options) {
  return host.capabilities(options);
}
