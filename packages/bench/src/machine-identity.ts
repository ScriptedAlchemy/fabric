import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { arch, cpus, platform } from "node:os";
import { promisify } from "node:util";
import { hash } from "./derive.ts";
import type { MachineIdentity } from "./types.ts";

const execute = promisify(execFile);
const sysctl = async (name: string) => (await execute("sysctl", ["-n", name], { timeout: 2000 })).stdout.trim();
const readText = async (path: string) => (await readFile(path, "utf8").catch(() => "")).replaceAll("\0", "").trim();

export async function readLocalMachineIdentity(): Promise<MachineIdentity> {
  const processors = cpus();
  const host = { architecture: arch(), platform: platform(), cores: processors.length };
  if (host.platform === "darwin") {
    const [bootId, model, cpu] = await Promise.all([sysctl("kern.bootsessionuuid"), sysctl("hw.model"), sysctl("machdep.cpu.brand_string")]);
    if (!bootId) throw new Error("Could not read the host boot identifier");
    return { ...host, hardwareModel: `${model} (${cpu})`, id: hash(bootId.toLowerCase()) };
  }
  if (host.platform === "linux") {
    const [bootId, dmiModel, deviceTreeModel, cpuInfo] = await Promise.all([
      readText("/proc/sys/kernel/random/boot_id"),
      readText("/sys/devices/virtual/dmi/id/product_name"),
      readText("/proc/device-tree/model"),
      readText("/proc/cpuinfo"),
    ]);
    const id = bootId || await readText("/etc/machine-id");
    if (!id) throw new Error("Could not read the host boot or machine identifier");
    const cpu = /^(?:model name|Hardware|Processor)[ \t]*:[ \t]*(\S[^\r\n]*)/m.exec(cpuInfo)?.[1]?.trim();
    return {
      ...host,
      hardwareModel: dmiModel || deviceTreeModel || cpu || processors[0]?.model || "unknown",
      id: hash(id.toLowerCase()),
    };
  }
  throw new Error(`Cannot read hardware identity for ${host.platform}`);
}
