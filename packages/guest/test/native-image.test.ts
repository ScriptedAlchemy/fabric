import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { selectNativeImageDir } from "../src/native-image.ts";

const base = resolve("checkout");
const hosts = [
  { platform: "linux", arch: "arm64", pageSize: 65536, hasVariant: true, expected: "build/native-vm/arm64-64k" },
  { platform: "linux", arch: "arm64", pageSize: 65536, hasVariant: false, expected: "build/native-vm/arm64" },
  { platform: "linux", arch: "arm64", pageSize: 4096, hasVariant: true, expected: "build/native-vm/arm64" },
  { platform: "linux", arch: "arm64", pageSize: undefined, hasVariant: true, expected: "build/native-vm/arm64" },
  { platform: "linux", arch: "x64", pageSize: 65536, hasVariant: true, expected: "build/native-vm/x86_64" },
  { platform: "darwin", arch: "arm64", pageSize: 16384, hasVariant: true, expected: "build/native-vm/arm64" },
  { platform: "darwin", arch: "arm64", pageSize: 65536, hasVariant: true, expected: "build/native-vm/arm64" },
  { platform: "linux", arch: "arm64", pageSize: 65536, hasVariant: true, override: "custom/image", expected: "custom/image" },
] as const;

test("native image selection matches Linux ARM64 64 KiB hosts and respects overrides", () => {
  for (const { expected, ...host } of hosts) {
    assert.equal(selectNativeImageDir(base, host), resolve(base, expected), JSON.stringify(host));
  }
});
