export function kernelAsset(memoryMiB: number | undefined, fallback: string) {
  return memoryMiB !== undefined && memoryMiB > 4096 && __UNKERNEL_BANKED_IMAGE__ ? __UNKERNEL_BANKED_IMAGE__.name : fallback;
}
