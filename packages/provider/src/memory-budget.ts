import { totalmem } from "node:os";
import { constrainedMemory } from "node:process";

/** Physical RAM capped by Node's process/cgroup limit; zero means no known constraint. */
export function hostMemoryLimitMiB() {
  return Math.floor(Math.min(totalmem(), constrainedMemory() || Infinity) / 1048576);
}

/**
 * Guests count against this budget by declared RAM, or by measured use once that is known. By default 10%
 * (at least 128 MiB) stays outside the budget for the host and worker overhead.
 * Process/workspace jobs have no guest RAM declaration and do not use it.
 */
export function providerMemoryBudget(requestedMiB?: number, memoryLimitMiB = hostMemoryLimitMiB()) {
  if (!Number.isSafeInteger(memoryLimitMiB) || memoryLimitMiB < 64) {
    throw new RangeError("The provider's effective memory limit must allow at least 64 MiB");
  }
  if (requestedMiB !== undefined && (!Number.isSafeInteger(requestedMiB) || requestedMiB < 64)) {
    throw new RangeError("memoryBudgetMiB must be a safe integer of at least 64 MiB");
  }
  if (requestedMiB !== undefined && requestedMiB > memoryLimitMiB) {
    throw new RangeError(`memoryBudgetMiB exceeds the provider's effective memory limit of ${memoryLimitMiB} MiB`);
  }
  const memoryBudgetMiB = requestedMiB ?? memoryLimitMiB - Math.max(128, Math.ceil(memoryLimitMiB / 10));
  if (memoryBudgetMiB < 64) throw new RangeError("The provider's memory limit leaves less than 64 MiB after host headroom");
  return memoryBudgetMiB;
}
