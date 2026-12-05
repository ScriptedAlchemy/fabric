import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { hardwareModel } from "../../../federation/fabric/hardware-model.mjs";
import { isSparkPair } from "./spark-cpus.mjs";

export async function trialHost() {
  const bootId = process.platform === "linux" ? (await readFile("/proc/sys/kernel/random/boot_id", "utf8").catch(() => "")).trim() : undefined;
  return { host: hostname(), bootId, platform: process.platform + "-" + process.arch, hardwareModel: await hardwareModel() };
}

export async function trialIsSparkPair(spec, exchange) {
  if (Array.isArray(spec.trialHosts)) return isSparkPair(spec.trialHosts);
  const local = await trialHost();
  const remote = JSON.parse(await exchange("trial-host", JSON.stringify(local)));
  return isSparkPair([local, remote]);
}
