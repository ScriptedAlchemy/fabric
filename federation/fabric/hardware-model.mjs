import { readFile } from "node:fs/promises";

export async function hardwareModel() {
  if (process.platform !== "linux") return undefined;
  for (const path of ["/sys/class/dmi/id/product_name", "/sys/firmware/devicetree/base/model"]) {
    const model = (await readFile(path, "utf8").catch(() => "")).replaceAll("\0", " ").trim();
    if (model) return model;
  }
}
