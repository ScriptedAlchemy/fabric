import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export const nativeJobProtocol = 11;

const variant = "build/native-vm/arm64-64k";

interface NativeImageHost {
  platform: NodeJS.Platform;
  arch: NodeJS.Architecture;
  pageSize: number | undefined;
  hasVariant: boolean;
  override?: string;
}

export function selectNativeImageDir(base: string, { platform, arch, pageSize, hasVariant, override }: NativeImageHost): string {
  if (override !== undefined) return resolve(base, override);
  if (platform === "linux" && arch === "arm64" && pageSize === 65536 && hasVariant) return resolve(base, variant);
  return resolve(base, "build/native-vm", arch === "x64" ? "x86_64" : arch);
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

export function nativeImageDirectory(base: string, override = process.env.FABRIC_NATIVE_IMAGE_DIR): string {
  return selectNativeImageDir(base, {
    platform: process.platform,
    arch: process.arch,
    pageSize: override === undefined ? hostPageSize() : undefined,
    hasVariant: override === undefined && existsSync(resolve(base, variant, "manifest.json")),
    ...(override === undefined ? {} : { override }),
  });
}
