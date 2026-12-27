import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableMemory, constrainedMemory } from "node:process";
import { hostMemoryLimitMiB } from "./memory-budget.ts";

const bytesPerMiB = 1024 * 1024;
const sampleLifetimeMs = 250;

export function defaultMemoryFloorMiB(effectiveBytes = hostMemoryLimitMiB() * bytesPerMiB) {
  return Math.max(1024, Math.ceil(effectiveBytes / bytesPerMiB / 20));
}

function meminfoKiB(text: string) {
  const fields = new Map<string, number>();
  for (const [, name, value] of text.matchAll(/^(\w+):[ \t]+(\d+)[ \t]+kB$/gm)) fields.set(name!, Number(value));
  return fields;
}

/**
 * MemAvailable, less the kernel's misc reclaimable pool. MemAvailable counts that pool, but a driver
 * shrinker gives it back far more slowly than page cache, so a guest sized from it meets host pressure
 * instead of memory. A host without such a pool has no misc part, and its reading does not change.
 */
export function parseMeminfo(text: string) {
  const fields = meminfoKiB(text);
  const available = fields.get("MemAvailable");
  if (available === undefined) return;
  const reclaimable = fields.get("KReclaimable"), slab = fields.get("SReclaimable");
  const pooled = reclaimable === undefined || slab === undefined ? 0 : Math.max(0, reclaimable - slab);
  return Math.max(0, Math.floor((available - pooled) / 1024));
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

export function parseCgroupFileCache(stat: string) {
  return [...stat.matchAll(/^(?:in)?active_file (\d+)$/gm)].reduce((bytes, [, count]) => bytes + Number(count), 0);
}

function cgroupFileCacheBytes() {
  try {
    const path = /^0::(\/.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))?.[1];
    return path === undefined ? 0 : parseCgroupFileCache(readFileSync(`/sys/fs/cgroup${path}/memory.stat`, "utf8"));
  } catch {
    return 0;
  }
}

/**
 * MemAvailable, capped by what the process's cgroup still allows when it has a limit. Node counts the cgroup's file
 * cache as used, but the kernel drops that cache before it refuses memory, as MemAvailable assumes for the host.
 */
export function linuxAvailableMemoryMiB(meminfo: string, constrainedBytes = constrainedMemory(), availableBytes = availableMemory(),
  fileCacheBytes = constrainedBytes ? cgroupFileCacheBytes() : 0) {
  const host = parseMeminfo(meminfo);
  if (host === undefined) return;
  return constrainedBytes ? Math.min(host, Math.floor(Math.min(constrainedBytes, availableBytes + fileCacheBytes) / bytesPerMiB)) : host;
}

export function readHostAvailableMemoryMiB() {
  try {
    if (process.platform === "linux") return linuxAvailableMemoryMiB(readFileSync("/proc/meminfo", "utf8"));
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
