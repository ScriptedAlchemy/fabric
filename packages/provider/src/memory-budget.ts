import { totalmem } from "node:os";
import { constrainedMemory } from "node:process";

export interface MemoryBudgetOptions {
  maxMemoryMiB?: number;
  memoryBudgetMiB?: number;
}

/** Physical RAM capped by Node's process/cgroup limit; zero means no known constraint. */
export function hostMemoryLimitMiB() {
  return Math.floor(Math.min(totalmem(), constrainedMemory() || Infinity) / 1048576);
}

/**
 * Admission reserves declared guest RAM, not resident memory. By default 10%
 * (at least 128 MiB) stays outside the budget for the host and worker overhead.
 * Process/workspace jobs have no guest RAM declaration and do not use it.
 */
export function providerMemoryLimits(limits: MemoryBudgetOptions = {}, {
  memoryLimitMiB = hostMemoryLimitMiB(), engineMemoryLimitMiB = Infinity,
}: { memoryLimitMiB?: number; engineMemoryLimitMiB?: number } = {}) {
  if (!Number.isSafeInteger(memoryLimitMiB) || memoryLimitMiB < 64) {
    throw new RangeError("The provider's effective memory limit must allow at least 64 MiB");
  }
  for (const name of ["maxMemoryMiB", "memoryBudgetMiB"] as const) {
    const value = limits[name];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 64)) {
      throw new RangeError(`${name} must be a safe integer of at least 64 MiB`);
    }
  }
  if (limits.memoryBudgetMiB !== undefined && limits.memoryBudgetMiB > memoryLimitMiB) {
    throw new RangeError(`memoryBudgetMiB exceeds the provider's effective memory limit of ${memoryLimitMiB} MiB`);
  }
  const memoryBudgetMiB = limits.memoryBudgetMiB ?? memoryLimitMiB - Math.max(128, Math.ceil(memoryLimitMiB / 10));
  if (memoryBudgetMiB < 64) throw new RangeError("The provider's memory limit leaves less than 64 MiB after host headroom");
  const maxMemoryMiB = Math.min(limits.maxMemoryMiB ?? 2048, memoryBudgetMiB, engineMemoryLimitMiB);
  if (!Number.isSafeInteger(maxMemoryMiB) || maxMemoryMiB < 64) {
    throw new RangeError("The engine's guest memory limit must allow at least 64 MiB");
  }
  return { maxMemoryMiB, memoryBudgetMiB, memoryLimitMiB, memoryHeadroomMiB: memoryLimitMiB - memoryBudgetMiB };
}
