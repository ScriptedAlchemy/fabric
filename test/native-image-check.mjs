import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeImageDirectory } from "../packages/guest/src/native-image.ts";
import { readNativeImage } from "../scripts/native-image-check.mjs";

const checkout = fileURLToPath(new URL("../", import.meta.url));
const recipe = join(checkout, "native/vm-image");

export function readCurrentNativeImage(directory = nativeImageDirectory(checkout), source = recipe) {
  return readNativeImage(directory, source);
}
