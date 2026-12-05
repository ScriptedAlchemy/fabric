// A shared memory64 has at most 262144 Wasm pages on the supported V8 hosts.
export const needsBanks = memoryMiB => memoryMiB > 16384;

export function kernelAsset(memoryMiB, fallback) {
  return memoryMiB > 4096 && __UNKERNEL_BANKED_IMAGE__ ? __UNKERNEL_BANKED_IMAGE__.name : fallback;
}
