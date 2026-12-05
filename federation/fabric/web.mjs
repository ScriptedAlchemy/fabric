import { kernelAsset, needsBanks } from "./banked.mjs";
import { createKernel as createSingleMemoryKernel } from "unkernel";
import { FabricUnavailableError } from "./errors.mjs";

// Browsers cannot observe page faults or open verbs queue pairs, so a page
// boots local guests and reports the fabric as unavailable.
const reason = "a browser has no userfaultfd, native pager or RDMA transport";

export { FabricUnavailableError };

export const hostName = "browser";

export async function runLinuxImage() {
  throw new FabricUnavailableError("native-linux-image", "a browser cannot launch a local hardware hypervisor");
}

export async function boot(kernel, { cpus, ...options } = {}) {
  if (options.onlineCpus !== undefined) throw new FabricUnavailableError("late-cpu-online", "this slice adds CPUs on Node hosts only");
  if (options.restore === undefined) {
    cpus ??= globalThis.navigator?.hardwareConcurrency ?? 1;
    if (kernel === undefined && __UNKERNEL_BUNDLED_CPU_LIMIT__) cpus = Math.min(cpus, __UNKERNEL_BUNDLED_CPU_LIMIT__);
  }
  const memoryMiB = options.restore ? options.restore.memory.byteLength / 1048576 : options.memoryMiB;
  const createKernel = needsBanks(memoryMiB) ? (await import("#unkernel-banked")).createKernel : createSingleMemoryKernel;
  return createKernel({ ...options, kernel: kernel ?? new URL(kernelAsset(memoryMiB, cpus > 1 && !options.restore ? __UNKERNEL_BUNDLED_SMP_ASSET__ : "unkernel.wasm"), __webpack_public_path__), worker: true, cpus });
}

export function remoteBase() { return new URL(__webpack_public_path__); }

export async function readAsset(name) {
  const url = new URL(name, remoteBase());
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to fetch ${url.href} (HTTP ${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

export async function capabilities() {
  const no = { available: false, reason };
  return { host: "browser", sharedArrayBuffer: typeof SharedArrayBuffer === "function" && globalThis.crossOriginIsolated === true,
    coherentPaging: no, userfaultfd: no, pager: no, lz4: no, cuda: no, rdma: no,
    webgpu: typeof navigator === "object" && "gpu" in navigator ? { available: true } : { available: false, reason: "no navigator.gpu" } };
}

export async function bootFabric() { throw new FabricUnavailableError("coherentPaging", reason); }
export async function joinFabric() { throw new FabricUnavailableError("coherentPaging", reason); }
