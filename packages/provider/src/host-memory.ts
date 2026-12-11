import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableMemory, constrainedMemory } from "node:process";
import { hostMemoryLimitMiB } from "./memory-budget.ts";

const bytesPerMiB = 1024 * 1024;
const sampleLifetimeMs = 250;

export function defaultMemoryFloorMiB(effectiveBytes = hostMemoryLimitMiB() * bytesPerMiB) {
  return Math.max(1024, Math.ceil(effectiveBytes / bytesPerMiB / 20));
}

export function parseMeminfo(text: string) {
  const available = /^MemAvailable:[ \t]+(\d+)[ \t]+kB$/m.exec(text)?.[1];
  if (available !== undefined) return Math.floor(Number(available) / 1024);
}

export function parseVmStat(text: string) {
  const pageSize = /\(page size of (\d+) bytes\)/.exec(text)?.[1];
  if (pageSize === undefined || Number(pageSize) === 0) return;
  let pages = 0;
  for (const name of ["free", "inactive", "purgeable"]) {
    const count = new RegExp(`^Pages ${name}:[ \\t]+(\\d+)\\.$`, "m").exec(text)?.[1];
    if (count === undefined) return;
    pages += Number(count);
  }
  return Math.floor(pages * Number(pageSize) / bytesPerMiB);
}

export function readHostAvailableMemoryMiB() {
  try {
    if (process.platform === "linux") {
      const host = parseMeminfo(readFileSync("/proc/meminfo", "utf8"));
      if (host === undefined) return;
      return constrainedMemory() ? Math.min(host, Math.floor(availableMemory() / bytesPerMiB)) : host;
    }
    if (process.platform === "darwin") {
      return parseVmStat(execFileSync("/usr/bin/vm_stat", { encoding: "utf8", timeout: 100 }));
    }
    return Math.floor(availableMemory() / bytesPerMiB);
  } catch {
    return undefined;
  }
}

export function hostMemorySampler(readAvailableMemoryMiB = readHostAvailableMemoryMiB) {
  let sample: { readonly at: number; readonly availableMiB: number | undefined } | undefined;
  return () => {
    const at = performance.now();
    if (!sample || at - sample.at >= sampleLifetimeMs) {
      const available = readAvailableMemoryMiB();
      const availableMiB = available !== undefined && Number.isSafeInteger(available) && available >= 0 ? available : undefined;
      sample = { at, availableMiB };
    }
    return sample;
  };
}
