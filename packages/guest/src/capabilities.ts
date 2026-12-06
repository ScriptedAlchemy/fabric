export interface GuestCapabilities {
  host: string;
  sharedArrayBuffer: boolean;
  hardwareModel?: string | undefined;
  cores?: number;
  memoryMiB?: number;
  sharedMemory64LimitMiB?: number;
}

import { availableParallelism, totalmem } from "node:os";
import { hardwareModel } from "./hardware-model.ts";
import { hostKey } from "./native.ts";

// The engine rejects an oversized memory at compile time, so a declaration
// measures the addressing limit without reserving any memory.
export function sharedMemory64LimitMiB(ceilingMiB = 1 << 24) {
  function accepts(mib: number) {
    const pages = mib * 16;
    const maximum = [];
    let rest = pages;
    do {
      const next = Math.floor(rest / 128);
      maximum.push((rest % 128) | (next ? 0x80 : 0));
      rest = next;
    } while (rest);
    const entry = [1, 3, 101, 110, 118, 6, 109, 101, 109, 111, 114, 121, 2, 7, 1, ...maximum];
    try {
      new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 2, entry.length, ...entry));
      return true;
    } catch (error) {
      if (error instanceof WebAssembly.CompileError) return false;
      throw error;
    }
  }
  if (!accepts(1)) return 0;
  let low = 1, high = ceilingMiB;
  if (accepts(high)) return high;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (accepts(middle)) low = middle; else high = middle;
  }
  return low;
}

/** Local execution and addressing capabilities, not guest membership. */
export async function probeCapabilities(): Promise<GuestCapabilities> {
  return {
    host: hostKey(), hardwareModel: await hardwareModel(),
    cores: availableParallelism(),
    memoryMiB: Math.floor(totalmem() / 1048576),
    sharedArrayBuffer: typeof SharedArrayBuffer === "function",
    sharedMemory64LimitMiB: sharedMemory64LimitMiB(),
  };
}
