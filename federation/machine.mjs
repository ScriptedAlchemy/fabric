// The federated machine. A host imports it with the standard runtime:
//   const { boot } = await federation.loadRemote("unkernel_remote/machine");
//   const vm = await boot({ cpus: 4, memoryMiB: 512 });
// The remote reads its kernel, worker and native artifacts relative to the
// manifest it was loaded from. `fabric` runs one guest across two hosts.
import * as host from "#unkernel-fabric";

export const { FabricUnavailableError } = host;

function isKernel(value) {
  return value instanceof Uint8Array || value instanceof ArrayBuffer || value instanceof URL ||
    typeof value === "string" || value instanceof WebAssembly.Module ||
    (typeof Response === "function" && value instanceof Response);
}

/**
 * boot(options) or boot(kernel, options).
 *   options.fabric = { role: "primary", transport, policy, ... } boots one
 *   guest whose vCPUs and RAM span this host and a secondary that called join().
 */
export async function boot(kernel, options) {
  if (!isKernel(kernel)) [kernel, options] = [kernel?.kernel, kernel];
  options ??= {};
  if (!options.fabric) return host.boot(kernel, options);
  if ((options.fabric.role ?? "primary") !== "primary") throw new RangeError("boot() starts the primary; call join() on the secondary");
  return host.bootFabric(kernel, options);
}

/** Contribute this host's vCPUs and pages to a guest booted by a primary. */
export async function join(options = {}) {
  if (!options.fabric) throw new TypeError("join() needs fabric options");
  return host.joinFabric(options.kernel, options);
}

/** What this host can contribute: userfaultfd, LZ4, CUDA, Metal, RDMA, address limits. */
export function capabilities(options) {
  return host.capabilities(options);
}
