import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statfsSync } from "node:fs";
import { availableParallelism, homedir, hostname } from "node:os";

export const bootId = "/proc/sys/kernel/random/boot_id";
export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

export function hostSnapshot(interfaces) {
  const read = path => readFileSync(path, "utf8").trim();
  const path = "/sys/class/net/";
  const counters = name => Object.fromEntries(["rx_bytes", "tx_bytes", "rx_dropped", "tx_dropped"].map(counter =>
    [counter, Number(read(path + name + "/statistics/" + counter))]));
  const { bavail, bsize } = statfsSync(homedir());
  const virtualization = spawnSync("systemd-detect-virt", { encoding: "utf8" });
  return { at: new Date().toISOString(), host: hostname(), virtualization: virtualization.stdout?.trim(),
    cores: availableParallelism(), machineIdSha256: sha256(readFileSync("/etc/machine-id")), hostBootId: read(bootId),
    uptime: read("/proc/uptime"), load: read("/proc/loadavg"),
    availableKiB: Number(read("/proc/meminfo").match(/^MemAvailable:\s+(\d+)/m)[1]),
    diskAvailableGiB: bavail * bsize / 1024 ** 3, cpu: read("/proc/stat").split("\n")[0],
    cpuPressure: read("/proc/pressure/cpu"), interfaces: Object.fromEntries(interfaces.map(name => [name, counters(name)])) };
}

if (import.meta.main) console.log(JSON.stringify(hostSnapshot(process.argv.slice(2))));
