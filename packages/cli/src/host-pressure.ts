import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { defaultMemoryFloorMiB, linuxAvailableMemoryMiB, parseVmStat } from "@fabric/provider/host-memory";
import { privateWrite } from "@fabric/provider/provider-identity";

interface PressureSample {
  stalled?: number | undefined;
  swapOut?: number | undefined;
  level?: number | undefined;
  availableMiB?: number | undefined;
}

async function readCounter(path: string, args?: string[]) {
  try {
    if (!args) return readFileSync(path, "utf8");
    return (await promisify(execFile)(path, args, { timeout: 750 })).stdout;
  } catch {
    return "";
  }
}

export async function readPressure(platform = process.platform, read = readCounter): Promise<PressureSample> {
  if (platform === "linux") {
    const stalled = /^some avg10=([\d.]+)/m.exec(await read("/proc/pressure/memory"))?.[1];
    const swapOut = /^pswpout (\d+)$/m.exec(await read("/proc/vmstat"))?.[1];
    return { stalled: stalled === undefined ? undefined : Number(stalled), swapOut: swapOut === undefined ? undefined : Number(swapOut),
      availableMiB: linuxAvailableMemoryMiB(await read("/proc/meminfo")) };
  }
  if (platform !== "darwin") return {};
  const [pressure, stats] = await Promise.all([
    read("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]),
    read("/usr/bin/vm_stat", []),
  ]);
  const swapOut = /^Swapouts:\s+(\d+)\./m.exec(stats)?.[1];
  return { level: pressure.trim() ? Number(pressure) : undefined, swapOut: swapOut === undefined ? undefined : Number(swapOut),
    availableMiB: parseVmStat(stats) };
}

/**
 * Sample once per second, independently of how often clients ask for offers.
 *
 * Linux swaps and stalls with tens of GiB available when free memory is too fragmented for the 2 MiB blocks a guest
 * asks for. So while the host has `marginMiB` more than its floor, swap-out does not count, and stalls count only at a
 * level that means guests barely run. `promisedMiB` is memory that looks available but will be taken back.
 */
export function hostPressure(floorMiB = defaultMemoryFloorMiB(), marginMiB = defaultMemoryFloorMiB()) {
  let previous: number | undefined;
  let saturated = 0, swapping = 0, healthy = 0;
  let reason: string | undefined;
  return (cpu: number | undefined, { stalled = 0, swapOut, level, availableMiB = 0 }: PressureSample, promisedMiB = 0) => {
    const ample = availableMiB - promisedMiB >= floorMiB + marginMiB;
    const stallLimit = ample ? 40 : 10;
    saturated = cpu !== undefined && cpu >= 95 ? saturated + 1 : 0;
    swapping = !ample && swapOut !== undefined && previous !== undefined && swapOut - previous >= 1024 ? swapping + 1 : 0;
    previous = swapOut;
    const busy = level !== undefined && level >= 2 ? `macOS memory pressure (${level >= 4 ? "critical" : "warning"})`
      : stalled >= stallLimit ? `memory pressure (PSI some avg10 ${stalled}%)`
      : swapping >= 2 ? "sustained swap-out" : saturated >= 5 ? `sustained CPU load (${cpu}%)` : undefined;
    if (busy) reason = busy;
    healthy = busy || saturated || swapping || stalled >= stallLimit / 2 ? 0 : healthy + 1;
    if (healthy >= 10) reason = undefined;
    return reason;
  };
}

// GB10 shares host RAM with CUDA. Its driver can report "Unknown" for the model
// and N/A for device-wide VRAM, but exposes per-compute-process allocations.
export function hasGb10(pci = "/sys/bus/pci/devices") {
  try {
    return readdirSync(pci).some(device => {
      try {
        return readFileSync(join(pci, device, "vendor"), "utf8").trim() === "0x10de" &&
          readFileSync(join(pci, device, "device"), "utf8").trim() === "0x2e12";
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

export function computeMemoryMiB(output: string) {
  let total = 0;
  for (const line of output.trim().split("\n")) {
    if (!line.trim()) continue;
    if (!/^\s*\d+\s*$/.test(line)) throw new Error("Unknown GPU compute allocation");
    total += Number(line);
    if (!Number.isSafeInteger(total)) throw new Error("Invalid GPU compute allocation");
  }
  return total;
}

async function readComputeMemory() {
  const { stdout } = await promisify(execFile)("nvidia-smi", [
    "--query-compute-apps=used_gpu_memory", "--format=csv,noheader,nounits",
  ], { timeout: 3000, maxBuffer: 65536 });
  return computeMemoryMiB(stdout);
}

/** Kept in a provider's home. It is not in `savedState`, because a damaged one stops no start. */
export const gpuPeakFile = "gpu-memory-peak.json";

// Keep a bounded history of minute peaks. A smaller model or a partial reload
// must not reset the high-water mark for the previous fifteen minutes.
export function gpuReservation(home: string, read = readComputeMemory, now = Date.now) {
  const file = join(home, gpuPeakFile);
  const peaks = new Map<number, number>();
  let current = 0, sampled: number | undefined, pending = false;
  try {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    for (const [minute, mib] of saved) {
      if (Number.isSafeInteger(minute) && Number.isSafeInteger(mib) && mib > 0) peaks.set(minute, mib);
    }
  } catch {
    // A first launch has no history, and a damaged file counts as none. Wait for a successful live probe before admitting jobs.
  }
  let dirty = false;
  return {
    async refresh() {
      if (pending) return;
      pending = true;
      try {
        current = await read();
        const at = now();
        const minute = Math.floor(at / 60_000);
        for (const key of peaks.keys()) {
          if (key < minute - 15 || key > minute) {
            peaks.delete(key);
            dirty = true;
          }
        }
        if (current > (peaks.get(minute) ?? 0)) {
          peaks.set(minute, current);
          dirty = true;
        }
        if (dirty) {
          await privateWrite(file, JSON.stringify([...peaks]));
          dirty = false;
        }
        sampled = at;
      } catch {
        sampled = undefined;
      } finally {
        pending = false;
      }
    },
    reservation: () => ({ current, peak: Math.max(0, ...peaks.values()) }),
    refusal: () => sampled === undefined || now() - sampled > 10_000 ? "GB10 compute memory sample unavailable" : undefined,
  };
}
