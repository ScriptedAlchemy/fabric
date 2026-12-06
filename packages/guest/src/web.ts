import type { CreateKernelOptions, KernelHandle, KernelSource } from "unkernel";
import type { PlatformBootOptions } from "./boot-options.ts";
import type { GuestCapabilities } from "./capabilities.ts";
import { kernelAsset, needsBanks } from "./banked.ts";
import { createKernel as createSingleMemoryKernel } from "unkernel";
import { FabricUnavailableError } from "./errors.ts";

export { FabricUnavailableError };

export const hostName = "browser";

export async function runLinuxImage() {
  throw new FabricUnavailableError("native-linux-image", "a browser cannot launch a local hardware hypervisor");
}

export async function probeNativeJob() {
  return { available: false, reason: "Use a Node host with Apple Virtualization or Linux KVM" };
}

export async function runNativeJob() {
  throw new FabricUnavailableError("native-vm", (await probeNativeJob()).reason);
}

export async function boot(kernel: KernelSource | undefined, { cpus, onlineCpus, signal, memoryMiB: requestedMemory, kernel: _optionKernel, restore, ...options }: PlatformBootOptions & { onlineCpus?: never } = {}): Promise<KernelHandle> {
  signal?.throwIfAborted();
  if (onlineCpus !== undefined) throw new FabricUnavailableError("late-cpu-online", "this slice adds CPUs on Node hosts only");
  if (restore === undefined) {
    cpus ??= globalThis.navigator?.hardwareConcurrency ?? 1;
    if (kernel === undefined && __UNKERNEL_BUNDLED_CPU_LIMIT__) cpus = Math.min(cpus, __UNKERNEL_BUNDLED_CPU_LIMIT__);
  }
  const memoryMiB = restore ? restore.memory.byteLength / 1048576 : requestedMemory;
  const workerOptions: CreateKernelOptions & { worker: true } = { ...options, worker: true,
    ...(cpus !== undefined && { cpus }), ...(signal !== undefined && { signal }),
    ...(requestedMemory !== undefined && { memoryMiB: requestedMemory }), ...(restore !== undefined && { restore }) };
  const createKernel = needsBanks(memoryMiB) ? (await import("#unkernel-banked")).createKernel : createSingleMemoryKernel;
  signal?.throwIfAborted();
  return createKernel({ ...workerOptions, kernel: kernel ?? new URL(kernelAsset(memoryMiB, (cpus ?? 0) > 1 && !restore ? __UNKERNEL_BUNDLED_SMP_ASSET__ : "unkernel.wasm"), __webpack_public_path__) });
}

export function remoteBase() { return new URL(__webpack_public_path__); }

export async function readAsset(name: string, base?: string | URL, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const url = new URL(name, base ?? remoteBase());
  try {
    const response = await fetch(url, { signal: signal ?? null });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Failed to fetch ${url.href} (HTTP ${response.status})`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    signal?.throwIfAborted();
    return bytes;
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}

export async function capabilities(): Promise<GuestCapabilities> {
  return { host: "browser", sharedArrayBuffer: typeof SharedArrayBuffer === "function" && globalThis.crossOriginIsolated === true };
}

