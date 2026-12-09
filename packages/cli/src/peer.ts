import { resolveNative } from "@fabric/guest/native";
import { loadPeerEngine } from "@fabric/peer/native";
import { nodeAssetBase } from "./build-dir.ts";

export async function nativePeer(signal: AbortSignal) {
  const addon = await resolveNative("fabric-peer-link", { base: nodeAssetBase, signal });
  return addon.path ? loadPeerEngine(addon.path) : undefined;
}
