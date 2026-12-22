import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export const nativeJobProtocol = 12;

const checkoutImages = "build/native-vm";

interface NativeImageHost {
  platform: NodeJS.Platform;
  arch: NodeJS.Architecture;
  pageSize: number | undefined;
  hasVariant: boolean;
  override?: string;
  images?: string;
}

export function selectNativeImageDir(base: string, { platform, arch, pageSize, hasVariant, override, images = checkoutImages }: NativeImageHost): string {
  if (override !== undefined) return resolve(base, override);
  if (platform === "linux" && arch === "arm64" && pageSize === 65536 && hasVariant) return resolve(base, images, "arm64-64k");
  return resolve(base, images, arch === "x64" ? "x86_64" : arch);
}

let pageSize: number | null | undefined;

export function hostPageSize(): number | undefined {
  if (process.platform !== "linux" || process.arch !== "arm64") return undefined;
  if (pageSize === undefined) {
    try {
      const bytes = Number(execFileSync("getconf", ["PAGESIZE"], { encoding: "utf8", timeout: 1000 }).trim());
      pageSize = Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
    } catch {
      pageSize = null;
    }
  }
  return pageSize ?? undefined;
}

/** The image for this host under `base/images`, or `override` relative to `base`. An ARM64 host with 64 KiB pages takes that variant when it is there. */
export function nativeImageDirectory(base: string, override = process.env.FABRIC_NATIVE_IMAGE_DIR, images = checkoutImages): string {
  return selectNativeImageDir(base, {
    platform: process.platform,
    arch: process.arch,
    pageSize: override === undefined ? hostPageSize() : undefined,
    hasVariant: override === undefined && existsSync(resolve(base, images, "arm64-64k", "manifest.json")),
    images,
    ...(override === undefined ? {} : { override }),
  });
}
