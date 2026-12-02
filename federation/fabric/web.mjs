import { createKernel } from "unkernel";
import { FabricUnavailableError } from "./errors.mjs";

// Browsers cannot observe page faults or open verbs queue pairs, so a page
// boots local guests and reports the fabric as unavailable.
const reason = "a browser has no userfaultfd, native pager or RDMA transport";

export { FabricUnavailableError };

export async function boot(kernel, options) {
  kernel ??= new URL("unkernel.wasm", __webpack_public_path__);
  return createKernel({ kernel, worker: true, cpus: options.cpus, memoryMiB: options.memoryMiB });
}

export async function capabilities() {
  const no = { available: false, reason };
  return { host: "browser", sharedArrayBuffer: typeof SharedArrayBuffer === "function" && globalThis.crossOriginIsolated === true,
    userfaultfd: no, pager: no, lz4: no, cuda: no, rdma: no,
    webgpu: typeof navigator === "object" && "gpu" in navigator ? { available: true } : { available: false, reason: "no navigator.gpu" } };
}

export async function bootFabric() { throw new FabricUnavailableError("userfaultfd", reason); }
export async function joinFabric() { throw new FabricUnavailableError("userfaultfd", reason); }
