// Only the release job supplies these artifacts. A normal pack must never
// pick up a developer's local image or host tools.
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nativeJobProtocol } from "../packages/guest/src/native-image.ts";
import { nativeSourceDigest, readNativeImage } from "./native-image-check.mjs";

export function stageMacAssets(stage, assets) {
  const input = join(assets, "arm64");
  const image = readNativeImage(input, join(stage, "setup/native/vm-image"), "arm64");
  if (!image || image.localTestOnly || image.format !== 1 || image.agentProtocol !== nativeJobProtocol ||
      image.pageSize !== 4096 || image.kernel !== "Image" || image.initramfs !== "initramfs.cpio.gz") {
    throw new Error("Expected a production ARM64 guest image");
  }
  const output = join(stage, "setup/build/native-vm/arm64");
  mkdirSync(output, { recursive: true });
  for (const name of [image.kernel, image.initramfs]) {
    const bytes = readFileSync(join(input, name));
    const entry = image.files[name];
    if (entry.bytes !== bytes.length || entry.sha256 !== digest(bytes)) throw new Error("Invalid guest artifact " + name);
    writeFileSync(join(output, name), bytes);
  }
  copyFileSync(join(input, "manifest.json"), join(output, "manifest.json"));

  const native = join(stage, "remote/node/native");
  const platform = "darwin-arm64";
  const manifest = JSON.parse(readFileSync(join(assets, "node/native/manifest.json"), "utf8"));
  const helper = "unkernel-vz";
  const record = manifest[platform][helper];
  const binary = readFileSync(join(assets, "node/native", platform, helper));
  if (record.file !== helper || digest(binary) !== record.sha256) throw new Error("Invalid macOS helper");
  if (record.source !== nativeSourceDigest(join(stage, "setup/native/vz"))) {
    throw new Error("The macOS helper was built from other sources than native/vz. Rebuild it with scripts/build-mac-helper.mjs");
  }
  mkdirSync(join(native, platform), { recursive: true });
  const target = join(native, platform, helper);
  writeFileSync(target, binary);
  chmodSync(target, 0o755);
  writeFileSync(join(native, "manifest.json"), JSON.stringify({ [platform]: { [helper]: record } }));
  copyFileSync(join(assets, "NOTICES.txt"), join(native, "NOTICES.txt"));
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}
