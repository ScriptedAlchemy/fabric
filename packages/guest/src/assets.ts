import { readFile } from "node:fs/promises";

// The host's artifact plugin hands each container the directory it was
// registered from (the artifact plugin's beforeInitContainer hook).
function registeredBase() {
  const instance = typeof __webpack_require__ === "function" ? __webpack_require__.federation?.instance : undefined;
  return instance?.options?.plugins?.find(plugin => plugin?.name === "unkernel_asset_base")?.assetBase;
}

// A browser remote's public path is resolved from its script URL. A Node
// remote keeps its build-time path, so it uses the location its host registered.
export function remoteBase(base: string | URL | undefined = undefined) {
  if (base !== undefined) return new URL(base);
  const publicPath = typeof __webpack_public_path__ === "string" ? __webpack_public_path__ : "";
  if (/^(file|https?):/.test(publicPath)) return new URL(publicPath);
  const registered = registeredBase();
  if (!registered) throw new Error("The remote cannot locate its manifest; load it with nodeRemotes() or pass assetBase");
  return new URL(registered);
}

export async function readAsset(name: string, base?: string | URL, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const url = new URL(name, remoteBase(base));
  if (url.protocol === "file:") return new Uint8Array(await readFile(url, { signal }));
  const response = await fetch(url, { signal: signal ?? null });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Failed to fetch ${url.href} (HTTP ${response.status})`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

export async function readTextAsset(name: string, base?: string | URL, signal?: AbortSignal) {
  return new TextDecoder().decode(await readAsset(name, base, signal));
}
