import { createKernel } from "unkernel";

export function boot(kernel, options = {}) {
  return createKernel({
    kernel,
    worker: true,
    cpus: options.cpus,
    memoryMiB: options.memoryMiB,
  });
}
