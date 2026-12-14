import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statfsSync, statSync } from "node:fs";
import { availableParallelism, homedir, hostname } from "node:os";
import { join } from "node:path";

export const bootId = "/proc/sys/kernel/random/boot_id";
export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

export function archiveInputBacking(directory) {
  function backing(input) {
    const path = realpathSync(input);
    const { filesystems: [mount] } = JSON.parse(execFileSync("findmnt",
      ["--json", "--target", path, "--output", "TARGET,SOURCE,FSTYPE,MAJ:MIN"], { encoding: "utf8" }));
    const device = "/sys/dev/block/" + mount["maj:min"];
    assert.ok(existsSync(device) && !realpathSync(device).startsWith("/sys/devices/virtual/"),
      `${input} resolves to ${path} on ${mount.fstype} (${mount.source}). Stage relay-input on a local disk.`);
    return { path, mount: mount.target, filesystem: mount.fstype, device: mount.source };
  }

  const root = backing(directory);
  assert.ok(statSync(root.path).isDirectory(), root.path + " must be the relay-input directory");
  const sources = [1, 2].map(id => {
    const input = join(root.path, `source-${id}.tar`);
    const source = backing(input);
    const info = statSync(source.path);
    assert.ok(source.path === input && info.isFile() && info.size > 0, input + " must be a nonempty regular archive in relay-input");
    return { id, ...source };
  });
  return { directory: root, sources };
}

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

if (import.meta.main) {
  const args = process.argv.slice(2);
  const snapshot = args[0] === "--archive-input" ? archiveInputBacking(args[1]) : hostSnapshot(args);
  console.log(JSON.stringify(snapshot));
}
