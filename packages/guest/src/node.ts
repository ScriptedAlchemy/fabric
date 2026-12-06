import type { CreateKernelOptions, KernelHandle, KernelSource } from "unkernel";
import type { PlatformBootOptions } from "./boot-options.ts";
import type { CpuOnlineResult } from "./cpu-online.ts";
import { availableParallelism, hostname } from "node:os";
import { kernelAsset, needsBanks } from "./banked.ts";
import { createKernel as createSingleMemoryKernel, loadBytes } from "unkernel";
import { readAsset } from "./assets.ts";
import { probeCapabilities } from "./capabilities.ts";
import { kernelSupportsCpuOnline } from "./kernel-info.ts";
import { CpuOnlineError, onlineCpu, onlineCpusCmdline } from "./cpu-online.ts";

export { probeCapabilities as capabilities };
export { runLinuxImage } from "./linux-image.ts";
export { probeNativeJob, runNativeJob } from "./native-job.ts";
export { FabricUnavailableError } from "./errors.ts";
export { readAsset, remoteBase } from "./assets.ts";

export const hostName = hostname();

/** A guest on this host, with optional local CPU-online support. */
export async function boot(kernel: KernelSource | undefined, { cpus, onlineCpus, signal, memoryMiB: requestedMemory, kernel: _optionKernel, restore, ...options }: PlatformBootOptions = {}): Promise<KernelHandle & { onlineCpu?: (cpu: number) => Promise<CpuOnlineResult> }> {
  signal?.throwIfAborted();
  if (restore === undefined) {
    cpus ??= availableParallelism();
    if (kernel === undefined && __UNKERNEL_BUNDLED_CPU_LIMIT__) cpus = Math.min(cpus, __UNKERNEL_BUNDLED_CPU_LIMIT__);
  }
  const memoryMiB = restore ? restore.memory.byteLength / 1048576 : requestedMemory;
  const workerOptions: CreateKernelOptions & { worker: true } = { ...options, worker: true,
    ...(cpus !== undefined && { cpus }), ...(signal !== undefined && { signal }),
    ...(requestedMemory !== undefined && { memoryMiB: requestedMemory }), ...(restore !== undefined && { restore }) };
  const createKernel = needsBanks(memoryMiB) ? (await import("#unkernel-banked")).createKernel : createSingleMemoryKernel;
  kernel ??= await readAsset(kernelAsset(memoryMiB, (cpus ?? 0) > 1 && onlineCpus === undefined && !restore ? __UNKERNEL_BUNDLED_SMP_ASSET__ : "unkernel.wasm"), undefined, signal);
  signal?.throwIfAborted();
  if (onlineCpus === undefined) {
    if (!restore) return createKernel({ ...workerOptions, kernel });
    if (!(kernel instanceof WebAssembly.Module)) kernel = await loadBytes(kernel, { ...(signal !== undefined && { signal }) })
      .catch(error => { signal?.throwIfAborted(); throw error; });
    signal?.throwIfAborted();
    const supportsColdStart = kernelSupportsCpuOnline(kernel, { afterRestore: true });
    const vm = await createKernel({ ...workerOptions, kernel });
    return Object.assign(vm, { async onlineCpu(cpu: number) {
      if (!supportsColdStart) throw new CpuOnlineError("unsupported", cpu, "adding an offline CPU after local restore needs a version-2 CPU-online kernel");
      return onlineCpu(vm, cpu);
    } });
  }
  if (!(kernel instanceof WebAssembly.Module)) kernel = await loadBytes(kernel, { ...(signal !== undefined && { signal }) })
    .catch(error => { signal?.throwIfAborted(); throw error; });
  signal?.throwIfAborted();
  const cmdline = onlineCpusCmdline({ cpus, onlineCpus, cmdline: options.cmdline, restore: restore }, kernel);
  const vm = await createKernel({ ...workerOptions, kernel, ...(cmdline !== undefined && { cmdline }) });
  return Object.assign(vm, { onlineCpu: (cpu: number) => onlineCpu(vm, cpu) });
}

