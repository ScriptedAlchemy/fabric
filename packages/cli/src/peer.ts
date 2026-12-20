import { field } from "@fabric/contract/wire";
import { resolveNative } from "@fabric/guest/native";
import { loadPeerEngine } from "@fabric/peer/native";
import { nativeAssetBase } from "./build-dir.ts";

export async function nativePeer(signal: AbortSignal) {
  const addon = await resolveNative("fabric-peer-link", { base: nativeAssetBase, signal });
  if (!addon.path) return;
  try {
    return loadPeerEngine(addon.path);
  } catch (error) {
    if (process.platform === "linux" && field(error, "code") === "ERR_DLOPEN_FAILED" && error instanceof Error &&
        /^(libibverbs|librdmacm)\.so\.1: cannot open shared object file: No such file or directory$/.test(error.message)) return;
    throw error;
  }
}
