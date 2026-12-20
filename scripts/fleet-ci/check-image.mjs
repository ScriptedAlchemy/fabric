import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { nativeJobProtocol } from "../../packages/guest/src/native-image.ts";
import { readNativeImage } from "../native-image-check.mjs";

const variant = process.argv[2];
const directory = join("native-assets/images", variant);
const image = readNativeImage(directory, undefined, variant);
const kernel = variant === "x86_64" ? "bzImage" : "Image";
if (!image || image.localTestOnly || image.format !== 1 || image.agentProtocol !== nativeJobProtocol ||
    image.pageSize !== (variant === "arm64-64k" ? 65536 : 4096) ||
    image.kernel !== kernel || image.initramfs !== "initramfs.cpio.gz") {
  throw new Error("Expected a production guest image for " + variant);
}
for (const file of [kernel, image.initramfs]) {
  const bytes = readFileSync(join(directory, file));
  const entry = image.files[file];
  if (entry.bytes !== bytes.length || entry.sha256 !== createHash("sha256").update(bytes).digest("hex")) {
    throw new Error("Invalid guest artifact " + variant + "/" + file);
  }
}
