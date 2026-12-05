export function checkCpuRequest(cpus, primaryCpus, memoryMiB) {
  if ((cpus !== undefined && (!Number.isSafeInteger(cpus) || cpus < 2)) ||
      (primaryCpus !== undefined && (!Number.isSafeInteger(primaryCpus) || primaryCpus < 1 || (cpus !== undefined && primaryCpus >= cpus)))) {
    throw new RangeError("Both hosts need at least one vCPU");
  }
  if (!Number.isSafeInteger(memoryMiB) || memoryMiB < 64) throw new RangeError("Expected at least 64 MiB of guest RAM");
}

export function negotiateCpus(cpus, primaryCpus, local, remote) {
  if (![local, remote].every(n => Number.isSafeInteger(n) && n >= 1)) throw new RangeError("Invalid host core count");
  cpus ??= (primaryCpus ?? local) + remote;
  primaryCpus ??= Math.min(local, Math.max(cpus - remote, Math.ceil(cpus / 2)));
  if (primaryCpus > local) throw new RangeError("Primary host lacks the requested available cores");
  if (cpus - primaryCpus > remote) throw new RangeError("Secondary host lacks the requested available cores");
  return { cpus, primaryCpus };
}
