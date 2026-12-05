import { availableParallelism, hostname } from "node:os";
import { kernelAsset, needsBanks } from "./banked.mjs";
import { createKernel as createSingleMemoryKernel, loadBytes } from "unkernel";
import { readAsset } from "./assets.mjs";
import { probeCapabilities } from "./capabilities.mjs";
import { kernelSupportsCpuOnline } from "./kernel-info.mjs";
import { CpuOnlineError, onlineCpu, onlineCpusCmdline } from "./cpu-online.mjs";

export { probeCapabilities as capabilities };
export { runLinuxImage } from "./linux-image.mjs";
export { probeNativeJob, runNativeJob } from "./native-job.mjs";
export { FabricUnavailableError } from "./errors.mjs";
export { readAsset, remoteBase } from "./assets.mjs";

export const hostName = hostname();

/** A guest on this host, with optional local CPU-online support. */
export async function boot(kernel, { cpus, onlineCpus, ...options } = {}) {
  if (options.restore === undefined) {
    cpus ??= availableParallelism();
    if (kernel === undefined && __UNKERNEL_BUNDLED_CPU_LIMIT__) cpus = Math.min(cpus, __UNKERNEL_BUNDLED_CPU_LIMIT__);
  }
  const memoryMiB = options.restore ? options.restore.memory.byteLength / 1048576 : options.memoryMiB;
  const createKernel = needsBanks(memoryMiB) ? (await import("#unkernel-banked")).createKernel : createSingleMemoryKernel;
  kernel ??= await readAsset(kernelAsset(memoryMiB, cpus > 1 && onlineCpus === undefined && !options.restore ? __UNKERNEL_BUNDLED_SMP_ASSET__ : "unkernel.wasm"));
  if (onlineCpus === undefined) {
    if (!options.restore) return createKernel({ ...options, kernel, worker: true, cpus });
    if (!(kernel instanceof WebAssembly.Module)) kernel = await loadBytes(kernel);
    const supportsColdStart = kernelSupportsCpuOnline(kernel, { afterRestore: true });
    const vm = await createKernel({ ...options, kernel, worker: true, cpus });
    vm.onlineCpu = async cpu => {
      if (!supportsColdStart) throw new CpuOnlineError("unsupported", cpu, "adding an offline CPU after local restore needs a version-2 CPU-online kernel");
      return onlineCpu(vm, cpu);
    };
    return vm;
  }
  if (!(kernel instanceof WebAssembly.Module)) kernel = await loadBytes(kernel);
  const cmdline = onlineCpusCmdline({ cpus, onlineCpus, cmdline: options.cmdline, restore: options.restore }, kernel);
  const vm = await createKernel({ ...options, kernel, worker: true, cpus, cmdline });
  vm.onlineCpu = cpu => onlineCpu(vm, cpu);
  return vm;
}
